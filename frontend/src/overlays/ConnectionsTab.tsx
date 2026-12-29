import { type KeyboardEvent, type RefObject, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { AlertTriangle, CheckmarkBold, Copy, Info, Laptop, LogIn, LogOut, Monitor, MoreHorizontal, Pencil, Plus, Server, X } from "../lib/icons";
import { desktop, type RemoteDesktopConnection, type RemoteConnectionColor } from "../desktop/runtime";
import { remoteHostColors } from "../lib/remote-host-colors";
import { PROJECT_COLORS } from "../lib/project-appearance";
import { useAppStore } from "../stores";
import { useI18n } from "../i18n";
import { Tip } from "../components/Tooltip";
import { ContextMenu } from "../components/ContextMenu";
import { useEscapeKey, useFocusTrap } from "../hooks/useFocusTrap";
import { useWorkbenchFocusGuard } from "../hooks/useWorkbenchFocusGuard";
import { copyText } from "../lib/clipboard";
import { consumePendingSettingsDeepLink, type SettingsDeepLinkIntent } from "../lib/settings-navigation";
import { pushToast } from "./ToastContainer";
import { BrowserLinkIcon } from "../lib/destination-icons";
import { observeDialogHeight } from "../lib/dialog-height";
import { SettingsLaptopIcon } from "./SettingsHostIcon";
import { SettingsSourceIcon } from "./SettingsSourceIcon";
import { SettingsHotkeySourceIcon } from "./SettingsHotkeySourceIcon";
import "./ConnectionsTab.css";

const stripIpcErrorPrefix = (message: string): string =>
  message.replace(/^Error invoking remote method '[^']+':\s*(?:Error:\s*)?/i, "").trim();

const CONNECTION_VALIDATION_MESSAGES = {
  "A connection with this display name already exists": "已存在同名的连接",
  "Identity file path is required": "必须填写身份文件路径",
  "A connection name and target are required": "请填写连接名称和目标地址",
  "SSH hostname cannot start with a dash": "SSH 主机名不能以短横线开头",
  "SSH port must be between 1 and 65535": "SSH 端口必须在 1 到 65535 之间",
  "Invalid desktop connection color": "连接颜色无效",
  "Desktop connections use SSH or WSL": "仅支持 SSH 或 WSL 连接",
  "Only disconnected connections can be removed": "只能移除未连接的远程连接",
} as const;

const formatConnectionSaveError = (
  reason: unknown,
  tr: ReturnType<typeof useI18n>["t"],
  locale: ReturnType<typeof useI18n>["locale"],
  formatMessage: ReturnType<typeof useI18n>["formatMessage"],
): string => {
  const raw = reason instanceof Error ? reason.message : String(reason || "");
  const normalized = stripIpcErrorPrefix(raw);
  if (Object.hasOwn(CONNECTION_VALIDATION_MESSAGES, normalized)) {
    return tr(CONNECTION_VALIDATION_MESSAGES[normalized as keyof typeof CONNECTION_VALIDATION_MESSAGES]);
  }
  return formatMessage({
    id: "settings.remoteConnections.save.error",
    defaultMessage: locale === "en-US" ? "Failed to save remote connections" : "无法保存远程连接",
  });
};

const isImeComposing = (event: KeyboardEvent<HTMLElement>): boolean =>
  Boolean(
    event.nativeEvent.isComposing
    || (event as unknown as { isComposing?: boolean }).isComposing
    || event.keyCode === 229
    || event.nativeEvent.keyCode === 229
    || event.key === "Process",
  );

interface RemoteUpgradeGuidance {
  currentVersion?: string | null;
  minRequiredVersion?: string;
  upgradeCommand?: string;
  wslTooltip?: string | null;
  versionTooltip?: string;
  kind?: string;
  distribution?: string;
}

type ExtendedRemoteConnection = RemoteDesktopConnection & {
  updateRequired?: boolean;
  upgradeGuidance?: RemoteUpgradeGuidance;
  authRequired?: boolean;
  authStatus?: string;
  authMessage?: string;
  busy?: boolean;
  busyOperation?: string;
  connectionFailed?: boolean;
  error?: string;
};

interface RemoteAuthStatusResult {
  id: string;
  connected?: boolean;
  authenticated?: boolean;
  loginRequired?: boolean;
  status?: string;
  message?: string;
}

interface RemotePathValidationResult {
  valid: boolean;
  code?: string;
  error?: string;
  normalizedPath?: string;
}

type ExtendedConnectionsApi = NonNullable<NonNullable<ReturnType<typeof desktop>>["connections"]> & {
  logout?: (id: string, options?: { runRemoteCli?: boolean }) => Promise<{ id?: string; loggedOut?: boolean; authStatus?: string } | void>;
  authStatus?: (id: string) => Promise<RemoteAuthStatusResult>;
  validatePath?: (id: string, remotePath: string) => Promise<RemotePathValidationResult>;
};

interface StructuredRemoteError {
  code?: string;
  details?: RemoteUpgradeGuidance;
  message?: string;
}

const isUpdateRequired = (connection: ExtendedRemoteConnection): boolean =>
  Boolean(connection.updateRequired || connection.disconnectReason === "update_required");

const isAuthRequired = (connection: ExtendedRemoteConnection): boolean =>
  Boolean(
    connection.authRequired
    || connection.authStatus === "login_required"
    || connection.disconnectReason === "login_required",
  );

const isConnectionFailed = (connection: ExtendedRemoteConnection): boolean =>
  Boolean(connection.connectionFailed || connection.disconnectReason === "connection_failed");

const isSshAuthPaused = (connection: ExtendedRemoteConnection): boolean =>
  connection.status === "ssh_authentication_paused"
  || connection.disconnectReason === "ssh_authentication_paused"
  || connection.authPaused === true;

const isRemovableConnection = (connection: ExtendedRemoteConnection): boolean =>
  connection.status !== "connected" && connection.status !== "connecting" && !connection.busy;

const connectionStatusText = (
  connection: ExtendedRemoteConnection,
  tr: ReturnType<typeof useI18n>["t"],
  locale: ReturnType<typeof useI18n>["locale"],
  formatMessage: ReturnType<typeof useI18n>["formatMessage"],
): string => {
  if (connection.busy) {
    if (connection.busyOperation === "logout") return locale === "en-US" ? "Logging out…" : "正在登出…";
    if (connection.busyOperation === "disconnect") return locale === "en-US" ? "Disconnecting…" : "正在断开…";
    return formatMessage({
      id: "settings.remoteControlConnections.availability.busy",
      defaultMessage: locale === "en-US" ? "Busy" : "忙碌中",
    });
  }
  if (connection.status === "connected") return tr("已连接");
  if (connection.status === "connecting") {
    return formatMessage({
      id: "settings.remoteControlConnections.availability.connecting",
      defaultMessage: locale === "en-US" ? "Connecting" : "正在连接",
    });
  }
  if (isUpdateRequired(connection)) {
    return locale === "en-US" ? "Update required" : "需要升级";
  }
  if (isAuthRequired(connection)) {
    return formatMessage({
      id: "settings.remoteConnections.auth.title",
      defaultMessage: locale === "en-US" ? "Login required" : "需要登录",
    });
  }
  if (isSshAuthPaused(connection)) {
    return locale === "en-US" ? "SSH authentication paused" : "SSH 鉴权已暂停";
  }
  if (isConnectionFailed(connection)) {
    return formatMessage({
      id: "settings.remoteControlConnections.availability.connectionFailed",
      defaultMessage: locale === "en-US" ? "Connection failed" : "连接失败",
    });
  }
  return tr("未连接");
};

const remoteLoginCommand = (connection: ExtendedRemoteConnection): string => {
  if (connection.kind === "wsl") {
    const distro = connection.distribution?.trim();
    return distro ? `wsl.exe -d ${distro} -- minicode-host login` : "wsl.exe -- minicode-host login";
  }
  const target = connection.alias?.trim() || connection.sshHost?.trim() || "remote-host";
  return `ssh ${target} "minicode-host login"`;
};

const formatRemotePathValidationError = (
  result: RemotePathValidationResult,
  locale: ReturnType<typeof useI18n>["locale"],
  formatMessage: ReturnType<typeof useI18n>["formatMessage"],
): string => {
  if (result.code === "connect_first") {
    return formatMessage({
      id: "settings.remoteConnections.remoteProjectPath.connectFirst",
      defaultMessage: locale === "en-US"
        ? "Connect to the SSH host to finish adding this project"
        : "请先连接到此远程主机，再选择远程项目路径。",
    });
  }
  return result.error?.trim()
    || formatMessage({
      id: "settings.remoteConnections.remoteProjectPath.invalid",
      defaultMessage: locale === "en-US"
        ? "Remote project folder must be an absolute path"
        : "请输入有效的远程项目绝对路径。",
    });
};

export const ConnectionsTab = ({
  active,
  deepLinkIntent,
  onDeepLinkHandled,
}: {
  active: boolean;
  deepLinkIntent?: SettingsDeepLinkIntent | null;
  onDeepLinkHandled?: () => void;
}) => {
  const { t: tr, locale, formatMessage } = useI18n();
  const api = desktop()?.connections as ExtendedConnectionsApi | undefined;
  const [connections, setConnections] = useState<ExtendedRemoteConnection[]>([]);
  const assignedColors = useMemo(() => remoteHostColors(connections.map(host => host.id)), [connections]);
  const [kind, setKind] = useState<"ssh" | "wsl">("ssh");
  const [sshAliases, setSshAliases] = useState<string[]>([]);
  const [wslDistributions, setWslDistributions] = useState<string[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [listError, setListError] = useState("");
  const [busy, setBusy] = useState<ReadonlySet<string>>(() => new Set());
  const markBusy = (id: string, pending: boolean) => setBusy(current => {
    const next = new Set(current);
    if (pending) next.add(id);
    else next.delete(id);
    return next;
  });
  const [loginDialog, setLoginDialog] = useState<{ connectionId: string; error: string } | null>(null);
  const [devicesDeepLink, setDevicesDeepLink] = useState<{
    subpath: string;
    pairingCode?: string;
    projectPath?: string;
    activate?: string;
  } | null>(null);
  const [editor, setEditor] = useState<{ draft: RemoteDesktopConnection; mode: "add" | "edit"; error?: string } | null>(null);
  const [discoveryError, setDiscoveryError] = useState("");
  const [discoveryOpen, setDiscoveryOpen] = useState(false);
  const [selectedAliases, setSelectedAliases] = useState<string[]>([]);
  const [discovering, setDiscovering] = useState(false);
  const [savingAliases, setSavingAliases] = useState(false);
  const [detailsId, setDetailsId] = useState<string | null>(null);
  const [menu, setMenu] = useState<{ connection: ExtendedRemoteConnection; anchor: HTMLButtonElement } | null>(null);
  const activeRef = useRef(active);
  const activeEpochRef = useRef(0);
  const addTrigger = useRef<HTMLButtonElement>(null);
  const sshDiscoverySeqRef = useRef(0);
  const closeDiscovery = () => {
    sshDiscoverySeqRef.current += 1;
    setDiscovering(false);
    setDiscoveryOpen(false);
    setDiscoveryError("");
  };
  activeRef.current = active;
  useEffect(() => {
    activeRef.current = active;
    if (!active) {
      activeEpochRef.current += 1;
      setDiscovering(false);
      setMenu(null);
    }
  }, [active]);
  useEffect(() => {
    if (!active || !api) return;
    let cancelled = false;
    // RemoteDesktop.list also broadcasts. The full live catalog can reach
    // this window before the reply to its original IPC invocation.
    let receivedCatalog = false;
    const publish = (items: RemoteDesktopConnection[]) => {
      if (cancelled) return;
      receivedCatalog = true;
      setConnections(items);
      setListError("");
      setLoading(false);
    };
    setLoading(true);
    const unsubscribe = api.onChanged(publish);
    void api.list().then(items => {
      if (!receivedCatalog) publish(items);
    }, (reason: Error) => {
      if (cancelled || receivedCatalog) return;
      setListError(reason.message);
      setLoading(false);
    });
    return () => { cancelled = true; unsubscribe(); };
  }, [active, api]);
  useEffect(() => {
    if (!active || kind !== "wsl" || !api) return;
    let cancelled = false;
    void api.discover("wsl").then(items => { if (!cancelled) { setWslDistributions(items.wslDistributions); setError(""); } },
      (reason: Error) => { if (!cancelled) setError(reason.message); });
    return () => { cancelled = true; };
  }, [active, kind, api]);
  useEffect(() => {
    if (!active) return;
    const applyDeepLink = (intent: SettingsDeepLinkIntent | null | undefined) => {
      if (!intent || intent.section !== "connections") return;
      const subpath = (intent.subpath || "").trim().toLowerCase();
      if (subpath.startsWith("wsl")) {
        setKind("wsl");
        onDeepLinkHandled?.();
        return;
      }
      if (subpath.startsWith("devices") || subpath.startsWith("remotecontrol")) {
        setKind("ssh");
        setDevicesDeepLink({
          subpath,
          pairingCode: intent.params?.pairingCode,
          projectPath: intent.params?.projectPath,
          activate: intent.params?.activate,
        });
        onDeepLinkHandled?.();
        return;
      }
      if (subpath.startsWith("ssh")) {
        setKind("ssh");
        if (subpath === "ssh/add" || intent.params?.name) {
          closeDiscovery();
          setError("");
          setEditor({
            mode: "add",
            draft: {
              id: crypto.randomUUID(),
              displayName: intent.params?.name || "",
              kind: "ssh",
              source: "manual",
              sshHost: intent.params?.name || "",
              sshPort: null,
              identity: "",
            },
          });
        }
        onDeepLinkHandled?.();
      }
    };
    if (deepLinkIntent?.section === "connections") {
      applyDeepLink(deepLinkIntent);
    } else {
      const pending = consumePendingSettingsDeepLink();
      if (pending?.section === "connections") applyDeepLink(pending);
    }
    const onDeepLink = (event: Event) => {
      const detail = (event as CustomEvent<SettingsDeepLinkIntent>).detail ?? null;
      if (detail?.section === "connections") applyDeepLink(detail);
    };
    window.addEventListener("settings:deep-link", onDeepLink);
    return () => window.removeEventListener("settings:deep-link", onDeepLink);
  }, [active, deepLinkIntent, onDeepLinkHandled]);
  const handleConnectionFailure = (id: string, reason: unknown, formatError?: (reason: unknown) => string) => {
    const structured = reason as StructuredRemoteError | undefined;
    const rawMessage = reason instanceof Error ? reason.message : String(reason || "");
    const cleanMessage = stripIpcErrorPrefix(rawMessage);
    if (structured?.code === "ERR_REMOTE_APP_SERVER_UPDATE_REQUIRED") {
      const guidance = structured.details;
      setConnections((current) => current.map((item) => (
        item.id === id
          ? {
              ...item,
              updateRequired: true,
              disconnectReason: "update_required",
              ...(guidance ? { upgradeGuidance: guidance } : {}),
              error: cleanMessage,
            }
          : item
      )));
      setError(cleanMessage || (locale === "en-US" ? "Remote MiniCode CLI update required." : "远程 MiniCode CLI 版本过低，请先升级。"));
      return;
    }
    if (structured?.code === "ERR_REMOTE_LOGIN_REQUIRED" || /login required/i.test(cleanMessage)) {
      setConnections((current) => current.map((item) => (
        item.id === id
          ? {
              ...item,
              authRequired: true,
              authStatus: "login_required",
              authMessage: cleanMessage,
              disconnectReason: "login_required",
            }
          : item
      )));
      setLoginDialog({ connectionId: id, error: cleanMessage });
      return;
    }
    if (structured?.code === "ERR_REMOTE_CONNECTION_BUSY") {
      setError(locale === "en-US"
        ? "This connection is busy with another operation. Please wait and try again."
        : "该连接正在执行其他操作，请稍后再试。");
      return;
    }
    setError(formatError ? formatError(reason) : cleanMessage);
  };
  const operate = async (id: string, operation: () => Promise<unknown>, formatError?: (reason: unknown) => string) => {
    markBusy(id, true); setError("");
    try { await operation(); }
    catch (reason) { handleConnectionFailure(id, reason, formatError); }
    finally { markBusy(id, false); }
  };
  const handleLogout = async (connection: ExtendedRemoteConnection) => {
    if (!api?.logout || busy.has(connection.id) || connection.busy) return;
    markBusy(connection.id, true); setError("");
    try {
      await api.logout(connection.id);
      setConnections((current) => current.map((item) => (
        item.id === connection.id
          ? {
              ...item,
              status: "disconnected",
              authRequired: true,
              authStatus: "login_required",
              authMessage: locale === "en-US"
                ? "Logged out from remote host. Authenticate the MiniCode CLI to reconnect."
                : "已从远程主机登出。请重新认证 MiniCode CLI 后再连接。",
            }
          : item
      )));
      pushToast(
        locale === "en-US"
          ? `Logged out of ${connection.displayName}`
          : `已登出 ${connection.displayName}`,
        "info",
      );
    } catch (reason) {
      handleConnectionFailure(connection.id, reason);
    } finally {
      markBusy(connection.id, false);
    }
  };
  const handleRetryLogin = async (connection: ExtendedRemoteConnection) => {
    if (!api || busy.has(connection.id) || connection.busy) return;
    markBusy(connection.id, true);
    setLoginDialog((current) => current ? { ...current, error: "" } : current);
    try {
      if (typeof api.authStatus === "function") {
        const snapshot = await api.authStatus(connection.id);
        if (snapshot?.loginRequired && snapshot.connected) {
          setLoginDialog({
            connectionId: connection.id,
            error: snapshot.message || (locale === "en-US"
              ? "Remote CLI is still not authenticated. Complete login on the remote host and try again."
              : "远程 CLI 仍未完成认证。请先在远程主机完成登录后重试。"),
          });
          return;
        }
      }
      await api.open(connection.id);
      setConnections((current) => current.map((item) => (
        item.id === connection.id
          ? { ...item, authRequired: false, authStatus: "authenticated", authMessage: undefined }
          : item
      )));
      setLoginDialog(null);
    } catch (reason) {
      const cleanMessage = stripIpcErrorPrefix(reason instanceof Error ? reason.message : String(reason || ""));
      setLoginDialog({
        connectionId: connection.id,
        error: cleanMessage || (locale === "en-US" ? "Authentication failed." : "远程认证检查失败。"),
      });
    } finally {
      markBusy(connection.id, false);
    }
  };
  const discoverSsh = async (options?: { openOnSuccess?: boolean }) => {
    const seq = ++sshDiscoverySeqRef.current;
    const epoch = activeEpochRef.current;
    setDiscovering(true); setDiscoveryError(""); setError("");
    try {
      const items = await api!.discover("ssh");
      if (activeRef.current && activeEpochRef.current === epoch && sshDiscoverySeqRef.current === seq) {
        setSshAliases([...items.sshAliases].sort((left, right) => left.localeCompare(right)));
        if (options?.openOnSuccess) {
          setSelectedAliases([]);
          setDiscoveryOpen(true);
        }
      }
    } catch (reason) {
      if (activeRef.current && activeEpochRef.current === epoch && sshDiscoverySeqRef.current === seq) {
        const message = (reason as Error).message;
        if (options?.openOnSuccess) setError(message);
        else setDiscoveryError(message);
      }
    } finally {
      if (sshDiscoverySeqRef.current === seq) setDiscovering(false);
    }
  };
  const add = () => void discoverSsh({ openOnSuccess: true });
  const addManually = () => {
    closeDiscovery(); setError("");
    setEditor({ mode: "add", draft: { id: crypto.randomUUID(), displayName: "", kind: "ssh", source: "manual", sshHost: "", sshPort: null, identity: "" } });
  };
  const remove = async (connection: ExtendedRemoteConnection) => {
    if (busy.has(connection.id) || !isRemovableConnection(connection)) return;
    await operate(connection.id, () => api!.remove(connection.id), (reason) => {
      console.error("[connections] remove_failed", { id: connection.id, reason });
      return formatConnectionSaveError(reason, tr, locale, formatMessage);
    });
  };
  if (!api) return <p className="settings-note">{tr("请在 MiniCode 桌面端管理连接。")}</p>;
  const visible = connections.filter(connection => connection.kind === kind);
  const availableSsh = sshAliases.filter(alias => !connections.some(connection => connection.kind === "ssh" && connection.alias === alias));
  const adding = discovering || savingAliases;
  const availableWsl = kind === "wsl"
    ? wslDistributions.filter(name => !connections.some(connection => connection.kind === "wsl" && connection.distribution === name)) : [];
  const details = connections.find(connection => connection.id === detailsId);
  const loginConnection = loginDialog ? connections.find(connection => connection.id === loginDialog.connectionId) ?? null : null;
  const connectSaved = async (connection: RemoteDesktopConnection) => {
    try {
      await api.connect(connection.id);
    } catch (reason) {
      console.error("[connections] post_save_connect_failed", { id: connection.id, reason });
      setError(formatMessage({
        id: "settings.remoteConnections.connectAfterSave.error",
        defaultMessage: locale === "en-US"
          ? "Saved {name}, but couldn’t connect over SSH"
          : "已保存 {name}，但无法通过 SSH 连接",
      }, { name: connection.displayName }));
    }
  };
  const saveDiscovered = async () => {
    if (!activeRef.current || savingAliases) return;
    const aliases = availableSsh.filter(alias => selectedAliases.includes(alias));
    if (!aliases.length) return;
    setSavingAliases(true); setDiscoveryError(""); setError("");
    try {
      const saved = await api.saveMany(aliases.map(alias => ({
        id: crypto.randomUUID(), displayName: alias, kind: "ssh", source: "discovered", alias, sshHost: alias, sshPort: null, identity: null,
      })));
      setSelectedAliases([]); closeDiscovery();
      await Promise.all(saved.map(connectSaved));
    } catch (reason) {
      console.error("[connections] save_many_failed", reason);
      setDiscoveryError(formatConnectionSaveError(reason, tr, locale, formatMessage));
    } finally {
      setSavingAliases(false);
    }
  };
  const saveConnection = async (connection: RemoteDesktopConnection) => {
    if (!editor || busy.has(connection.id)) return;
    const { draft, mode } = editor;
    markBusy(connection.id, true); setError("");
    setEditor(current => current?.draft === draft ? { ...current, error: undefined } : current);
    try {
      const saved = await api.save(connection);
      // A deep link may have opened another draft during the save. Preserve
      // that draft while still connecting the host the desktop accepted.
      setEditor(current => current?.draft === draft ? null : current);
      if (mode === "add" && saved) await connectSaved(saved);
    } catch (reason) {
      console.error("[connections] save_failed", reason);
      const message = formatConnectionSaveError(reason, tr, locale, formatMessage);
      setEditor(current => current?.draft === draft ? { ...current, error: message } : current);
    } finally {
      markBusy(connection.id, false);
    }
  };
  return <>
    {devicesDeepLink && (
      <section
        className="settings-group"
        data-connections-devices-deeplink="true"
        data-settings-anchor="devices"
        aria-label={locale === "en-US" ? "Remote devices & pairing" : "远程设备与配对"}
      >
        <div className="settings-card" style={{ padding: "12px 14px", display: "flex", flexDirection: "column", gap: "8px", fontSize: "12px" }}>
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "8px" }}>
            <strong style={{ fontSize: "13px" }}>
              {locale === "en-US" ? "Remote device pairing request" : "远程设备配对请求"}
            </strong>
            <button type="button" className="settings-action-button" onClick={() => setDevicesDeepLink(null)}>
              {locale === "en-US" ? "Dismiss" : "关闭"}
            </button>
          </div>
          <p className="settings-note" style={{ margin: 0 }}>
            {locale === "en-US"
              ? "Cloud relay device pairing is unavailable in standalone local mode. Use SSH or WSL remote connections below to connect directly to remote hosts."
              : "独立本地模式下不提供云端中继设备配对服务；请使用下方 SSH / WSL 远程连接直连目标开发机。"}
          </p>
          {(devicesDeepLink.pairingCode || devicesDeepLink.projectPath || devicesDeepLink.activate) && (
            <div style={{ display: "flex", flexWrap: "wrap", gap: "10px", fontFamily: "var(--font-mono)", fontSize: "11px", color: "var(--text-secondary)" }}>
              {devicesDeepLink.pairingCode && <span>pairingCode: {devicesDeepLink.pairingCode}</span>}
              {devicesDeepLink.projectPath && <span>projectPath: {devicesDeepLink.projectPath}</span>}
              {devicesDeepLink.activate && <span>activate: {devicesDeepLink.activate}</span>}
              {devicesDeepLink.pairingCode && (
                <button
                  type="button"
                  className="settings-action-button"
                  onClick={() => void copyText(devicesDeepLink.pairingCode!, locale === "en-US" ? "Pairing code" : "配对码")}
                >
                  {locale === "en-US" ? "Copy code" : "复制配对码"}
                </button>
              )}
            </div>
          )}
        </div>
      </section>
    )}
    {desktop()?.platformInfo.platform === "win32" && <nav className="settings-integration-tabs" aria-label={formatMessage({
      id: "settings.remoteConnections.tabs.ariaLabel",
      defaultMessage: locale === "en-US" ? "Connections view" : "连接类型",
    })}>
      <button type="button" aria-pressed={kind === "ssh"} onClick={() => setKind("ssh")}>{formatMessage({
        id: "settings.remoteConnections.tabs.ssh",
        defaultMessage: "SSH",
      })}</button>
      <button type="button" aria-pressed={kind === "wsl"} onClick={() => setKind("wsl")}>{formatMessage({
        id: "settings.remoteConnections.tabs.wsl",
        defaultMessage: "WSL",
      })}</button>
    </nav>}
    <section className="settings-group remote-connections">
      <header className="remote-connections-heading"><h3 className="settings-group-title">{formatMessage({ id: kind === "wsl"
        ? "settings.remoteConnections.wsl.header.title"
        : desktop()?.platformInfo.platform === "darwin"
          ? "settings.remoteConnections.ssh.header.title"
          : "settings.remoteConnections.ssh.header.title.windows" })}</h3>
        {kind === "ssh" && visible.length > 0 && <button ref={addTrigger} type="button" className="settings-action-button" disabled={adding} aria-busy={discovering} onClick={add}><Plus size={14} />{formatMessage({
          id: "settings.remoteConnections.add.short",
          defaultMessage: locale === "en-US" ? "Add" : "添加",
        })}</button>}</header>
      {loading ? <p className="settings-note remote-connections-loading" role="status">{formatMessage({
        id: kind === "wsl" ? "settings.remoteConnections.wsl.loading" : "settings.remoteConnections.ssh.loading",
        defaultMessage: locale === "en-US"
          ? (kind === "wsl" ? "Loading WSL connections…" : "Loading SSH connections…")
          : "正在读取连接…",
      })}</p> : visible.length === 0 && availableWsl.length === 0 ? <div className="remote-connections-empty" role="status">
        <div className="remote-connections-empty-icon" aria-hidden="true"><Laptop size={24} /><MoreHorizontal size={14} /><Server size={24} /></div><p>{kind === "ssh" ? formatMessage({
          id: "settings.remoteConnections.ssh.empty",
          defaultMessage: locale === "en-US"
            ? "Connect to a remote device through SSH connection"
            : "通过 SSH 连接到远程设备",
        }) : tr("未发现 WSL 连接")}</p>
        {kind === "ssh" && <button ref={addTrigger} type="button" className="settings-action-button" data-primary="true" disabled={adding} aria-busy={discovering} onClick={add}>{formatMessage({
          id: "settings.remoteConnections.add.short",
          defaultMessage: locale === "en-US" ? "Add" : "添加",
        })}</button>}</div> : <div className="settings-card">{[
        ...visible.map(connection => {
          const updateNeeded = isUpdateRequired(connection);
          const authNeeded = isAuthRequired(connection);
          const failed = isConnectionFailed(connection);
          const rowBusy = busy.has(connection.id) || Boolean(connection.busy);
          const guidance = connection.upgradeGuidance;
          const versionTooltip = guidance?.versionTooltip
            || (guidance?.minRequiredVersion
              ? formatMessage({
                id: "settings.remoteConnections.updateRequiredInline.tooltip",
                defaultMessage: locale === "en-US"
                  ? "Minimum required: {minRequiredVersion}. Currently installed: {currentVersion}"
                  : "最低要求版本：{minRequiredVersion}。当前版本：{currentVersion}。",
              }, {
                minRequiredVersion: guidance.minRequiredVersion,
                currentVersion: guidance.currentVersion || (locale === "en-US" ? "unknown" : "未知"),
              })
              : (connection.error || ""));
          const wslHint = guidance?.wslTooltip
            || (connection.kind === "wsl" && guidance?.minRequiredVersion
              ? formatMessage({
                id: "settings.remoteConnections.updateRequiredInline.wslTooltip",
                defaultMessage: locale === "en-US"
                  ? "Open your WSL distro and update the MiniCode CLI to {minRequiredVersion} or newer. Currently installed: {currentVersion}"
                  : "请打开 WSL 发行版并将 MiniCode CLI 升级至 {minRequiredVersion} 或更高版本。当前版本：{currentVersion}。",
              }, {
                minRequiredVersion: guidance.minRequiredVersion,
                currentVersion: guidance.currentVersion || (locale === "en-US" ? "unknown" : "未知"),
              })
              : "");
          const upgradeCmd = guidance?.upgradeCommand || (connection.kind === "wsl" && connection.distribution
            ? `wsl.exe -d ${connection.distribution} -- minicode-host upgrade`
            : "minicode-host upgrade");
          const statusTooltip = isSshAuthPaused(connection)
            ? (locale === "en-US"
              ? "Automatic reconnection paused after SSH authentication failed. Check credentials and connect again, or remove this connection."
              : "SSH 鉴权失败，已暂停自动重连。请检查凭据后重新连接，或移除该连接。")
            : updateNeeded
              ? [versionTooltip, wslHint].filter(Boolean).join(" ")
              : authNeeded
                ? (connection.authMessage || formatMessage({
                  id: "settings.remoteConnections.auth.description",
                  defaultMessage: locale === "en-US"
                    ? "Authenticate the MiniCode CLI on this remote machine to continue"
                    : "请在此远程主机上认证 MiniCode CLI 以继续。",
                }))
                : failed
                  ? connection.error
                  : undefined;
          return { displayName: connection.displayName, row: <div className="settings-row settings-row-compact remote-connection-row" key={`connection:${connection.id}`}>
        <ConnectionMarker color={connection.color} defaultColor={assignedColors[connection.id]} /><div className="settings-row-copy"><div className="settings-row-title">{connection.displayName}</div>
          <div className="settings-row-description" title={connection.sshHost || connection.distribution}>{connection.kind === "ssh" ? `${connection.sshHost}${connection.sshPort ? `:${connection.sshPort}` : ""}` : connection.distribution}</div>
          {updateNeeded && (
            <div className="remote-connection-inline-notice" data-notice-kind="update-required" title={statusTooltip}>
              <div className="remote-connection-inline-notice-copy">
                <AlertTriangle size={14} aria-hidden="true" />
                <span>
                  {formatMessage({
                    id: "settings.remoteConnections.updateRequiredInline",
                    defaultMessage: locale === "en-US" ? "Update your CLI version" : "远程 CLI 需要升级",
                  })}
                  {guidance?.minRequiredVersion ? (locale === "en-US" ? ` (>= ${guidance.minRequiredVersion})` : `（最低 ${guidance.minRequiredVersion}）`) : ""}
                  {guidance?.currentVersion ? (locale === "en-US" ? ` · current ${guidance.currentVersion}` : ` · 当前 ${guidance.currentVersion}`) : ""}
                </span>
              </div>
              {wslHint && <p className="remote-connection-inline-hint">{wslHint}</p>}
              <div className="remote-connection-inline-command">
                <code>{upgradeCmd}</code>
                <button
                  type="button"
                  className="settings-action-button"
                  aria-label={locale === "en-US" ? "Copy upgrade command" : "复制升级命令"}
                  onClick={() => void copyText(upgradeCmd, locale === "en-US" ? "Upgrade command" : "升级命令").then((copied) => {
                    if (copied) pushToast(formatMessage({
                      id: "settings.remoteConnections.details.copySuccess",
                      defaultMessage: locale === "en-US" ? "Copied to clipboard" : "已复制到剪贴板",
                    }), "info");
                  })}
                >
                  <Copy size={13} />
                </button>
              </div>
            </div>
          )}
          {!updateNeeded && authNeeded && (
            <div className="remote-connection-inline-notice" data-notice-kind="auth-required">
              <div className="remote-connection-inline-notice-copy">
                <LogIn size={14} aria-hidden="true" />
                <span>
                  {connection.authMessage || formatMessage({
                    id: "settings.remoteConnections.auth.description",
                    defaultMessage: locale === "en-US"
                      ? "Authenticate the MiniCode CLI on this remote machine to continue"
                      : "请在此远程主机上认证 MiniCode CLI 以继续。",
                  })}
                </span>
              </div>
              <button
                type="button"
                className="settings-action-button"
                disabled={rowBusy}
                onClick={() => setLoginDialog({ connectionId: connection.id, error: "" })}
              >
                {formatMessage({
                  id: "settings.remoteConnections.auth.title",
                  defaultMessage: locale === "en-US" ? "Login required" : "需要登录",
                })}
              </button>
            </div>
          )}
          {!updateNeeded && !authNeeded && failed && connection.error && (
            <div className="remote-connection-inline-notice" data-notice-kind="connection-failed" role="status">
              <div className="remote-connection-inline-notice-copy">
                <AlertTriangle size={14} aria-hidden="true" />
                <span>{connection.error}</span>
              </div>
            </div>
          )}
        </div>
        <div className="settings-row-control remote-connection-actions"><span className="remote-connection-status" data-auth-paused={isSshAuthPaused(connection) ? "true" : undefined} data-update-required={updateNeeded ? "true" : undefined} data-auth-required={authNeeded ? "true" : undefined} data-connection-failed={failed ? "true" : undefined} data-busy={connection.busy ? "true" : undefined} title={statusTooltip}><span className="remote-connection-status-dot" data-connected={connection.status === "connected" ? "true" : undefined} aria-hidden="true" />{connectionStatusText(connection, tr, locale, formatMessage)}</span>
          <button type="button" className="settings-action-button" disabled={rowBusy || connection.status === "connecting"} onClick={() => {
            if (authNeeded) {
              setLoginDialog({ connectionId: connection.id, error: "" });
              return;
            }
            void operate(connection.id, () => api.open(connection.id));
          }}>{busy.has(connection.id) ? formatMessage({
            id: "settings.remoteControlConnections.availability.connecting",
            defaultMessage: locale === "en-US" ? "Connecting" : "正在连接",
          }) : connection.busy ? formatMessage({
            id: "settings.remoteControlConnections.availability.busy",
            defaultMessage: locale === "en-US" ? "Busy" : "忙碌中",
          }) : connection.status === "connected" ? tr("打开") : tr("connections.action.connect")}</button>
          <button type="button" className="mc-icon-btn" aria-label={formatMessage({
            id: "settings.remoteConnections.table.actions.ariaLabel",
            defaultMessage: locale === "en-US" ? "{connectionName} actions" : "{connectionName}的连接操作",
          }, { connectionName: connection.displayName })} aria-haspopup="menu" onClick={event => setMenu({ connection, anchor: event.currentTarget })}><MoreHorizontal size={16} /></button></div>
      </div> };
        }),
        ...availableWsl.map(name => ({ displayName: name, row: <div className="settings-row settings-row-compact remote-connection-row" key={`wsl:${name}`}><Monitor size={20} /><div className="settings-row-copy"><div className="settings-row-title">{name}</div></div>
        <div className="settings-row-control remote-connection-actions"><button type="button" className="settings-action-button" disabled={busy.size > 0} onClick={() => void operate(name, async () => {
          const connection = await api.save({ id: crypto.randomUUID(), displayName: name, kind: "wsl", distribution: name }); if (connection) await api.open(connection.id);
        })}>{tr("connections.action.connect")}</button></div></div> })),
      ].sort((left, right) => left.displayName.localeCompare(right.displayName)).map(item => item.row)}</div>}
      {(error || listError) && !editor && !discoveryOpen && <div className="remote-connection-error-banner" role="alert"><AlertTriangle size={14} aria-hidden="true" /><p className="settings-note remote-connection-error">{error || listError}</p></div>}
    </section>
    {active && menu && <ContextMenu anchor={menu.anchor} position={{ x: menu.anchor.getBoundingClientRect().left, y: menu.anchor.getBoundingClientRect().bottom }} onClose={() => setMenu(null)} items={[
      { label: formatMessage({
        id: "settings.remoteConnections.detailsMenu",
        defaultMessage: locale === "en-US" ? "Details" : "详情",
      }), icon: <Info size={16} />, onClick: () => setDetailsId(menu.connection.id) },
      ...(isAuthRequired(menu.connection) ? [{
        label: formatMessage({
          id: "settings.remoteConnections.auth.title",
          defaultMessage: locale === "en-US" ? "Login required" : "需要登录",
        }),
        icon: <LogIn size={16} />,
        disabled: busy.has(menu.connection.id) || Boolean(menu.connection.busy),
        onClick: () => setLoginDialog({ connectionId: menu.connection.id, error: "" }),
      }] : []),
      ...(menu.connection.status === "connected" ? [{ label: tr("断开连接"), disabled: busy.has(menu.connection.id) || Boolean(menu.connection.busy), onClick: () => void operate(menu.connection.id, () => api.disconnect(menu.connection.id)) }] : []),
      ...(typeof api.logout === "function" && (menu.connection.status === "connected" || menu.connection.authStatus === "authenticated") ? [{
        label: formatMessage({
          id: "settings.remoteConnections.logout",
          defaultMessage: locale === "en-US" ? "Logout" : "登出",
        }),
        icon: <LogOut size={16} />,
        disabled: busy.has(menu.connection.id) || Boolean(menu.connection.busy),
        onClick: () => void handleLogout(menu.connection),
      }] : []),
      { label: tr("移除连接"), disabled: !isRemovableConnection(menu.connection) || busy.has(menu.connection.id), onClick: () => void remove(menu.connection) },
    ]} />}
    {details && <ConnectionDetails active={active} connection={details} defaultColor={assignedColors[details.id]} api={api} editDisabled={busy.size > 0 || discovering || savingAliases} onClose={() => setDetailsId(null)} onEdit={() => {
      setDetailsId(null); setError(""); setEditor({ mode: "edit", draft: { ...details } });
    }} />}
    {loginConnection && <RemoteLoginDialog
      active={active}
      connection={loginConnection}
      busy={busy.has(loginConnection.id) || Boolean(loginConnection.busy)}
      error={loginDialog?.error || ""}
      onClose={() => setLoginDialog(null)}
      onRetry={() => void handleRetryLogin(loginConnection)}
    />}
    {discoveryOpen && <SshDiscovery returnFocus={addTrigger} active={active} aliases={availableSsh} selectedAliases={selectedAliases} refreshing={discovering} saving={savingAliases} error={discoveryError}
      onClose={closeDiscovery} onRefresh={() => void discoverSsh()} onAddManually={addManually}
      onToggle={alias => setSelectedAliases(selected => selected.includes(alias) ? selected.filter(item => item !== alias) : [...selected, alias])}
      onSave={() => void saveDiscovered()} />}
    {editor && <ConnectionEditor key={editor.draft.id} returnFocus={editor.mode === "add" ? addTrigger : undefined} connections={connections} active={active} mode={editor.mode} draft={editor.draft} saving={busy.has(editor.draft.id)} error={editor.error || ""}
      onClearError={() => setEditor({ ...editor, error: undefined })} onClose={() => setEditor(null)}
      onSave={connection => void saveConnection(connection)} />}
  </>;
};

function ConnectionDetails({ active = true, connection, defaultColor, api, editDisabled, onClose, onEdit }: {
  defaultColor: string;
  active?: boolean;
  connection: ExtendedRemoteConnection;
  api: ExtendedConnectionsApi;
  editDisabled: boolean;
  onClose(): void;
  onEdit(): void;
}) {
  const { t: tr, locale, formatMessage } = useI18n();
  const focus = useFocusTrap(active);
  useWorkbenchFocusGuard(active);
  useEscapeKey(onClose, active, focus);
  const [remotePathInput, setRemotePathInput] = useState("");
  const [validatingPath, setValidatingPath] = useState(false);
  const [pathValidation, setPathValidation] = useState<RemotePathValidationResult | null>(null);
  // An IPC reply belongs to the path and live host that were checked. Keep
  // the draft across reconnects, but discard the old host's result.
  const pathCheck = useRef(0);
  useLayoutEffect(() => {
    setPathValidation(null);
    setValidatingPath(false);
    return () => { pathCheck.current++; };
  }, [active, connection.id, connection.kind, connection.status, connection.alias, connection.sshHost,
    connection.sshPort, connection.identity, connection.distribution, remotePathInput]);
  const fields: Array<{ label: string; value: string | null | undefined }> = connection.kind === "wsl" ? [{ label: formatMessage({
    id: "settings.remoteConnections.details.wslDistro",
    defaultMessage: locale === "en-US" ? "Distro" : "发行版",
  }), value: connection.distribution }] : [
    ...(connection.source === "discovered" && connection.alias?.trim() ? [{ label: formatMessage({
      id: "settings.remoteConnections.details.alias",
      defaultMessage: locale === "en-US" ? "Alias" : "别名",
    }), value: connection.alias.trim() }] : []),
    { label: formatMessage({
      id: "settings.remoteConnections.details.host",
      defaultMessage: locale === "en-US" ? "Host" : "主机",
    }), value: connection.sshHost },
    { label: formatMessage({
      id: "settings.remoteConnections.details.port",
      defaultMessage: locale === "en-US" ? "Port" : "端口",
    }), value: connection.sshPort == null ? null : String(connection.sshPort) },
    { label: formatMessage({
      id: "settings.remoteConnections.details.identity",
      defaultMessage: locale === "en-US" ? "Identity" : "身份",
    }), value: connection.identity },
  ];
  const version = connection.appServerVersion?.trim() || connection.upgradeGuidance?.currentVersion?.trim();
  if ((connection.status === "connected" || isUpdateRequired(connection)) && version) fields.push({ label: formatMessage({
    id: "settings.remoteConnections.details.version",
    defaultMessage: locale === "en-US" ? "Version" : "版本",
  }), value: version });
  if (isUpdateRequired(connection) && connection.upgradeGuidance?.minRequiredVersion) {
    fields.push({
      label: locale === "en-US" ? "Minimum version" : "最低要求版本",
      value: connection.upgradeGuidance.minRequiredVersion,
    });
  }
  const status = connectionStatusText(connection, tr, locale, formatMessage);
  const validateRemotePath = async () => {
    if (typeof api.validatePath !== "function" || validatingPath) return;
    const check = ++pathCheck.current;
    setValidatingPath(true);
    setPathValidation(null);
    try {
      const result = await api.validatePath(connection.id, remotePathInput);
      if (check === pathCheck.current) setPathValidation(result);
    } catch (reason) {
      if (check !== pathCheck.current) return;
      setPathValidation({
        valid: false,
        code: "error",
        error: stripIpcErrorPrefix(reason instanceof Error ? reason.message : String(reason || "")),
      });
    } finally {
      if (check === pathCheck.current) setValidatingPath(false);
    }
  };
  if (!active) return null;
  return createPortal(<div ref={focus} className="mc-dialog-backdrop remote-connection-backdrop" onMouseDown={event => { if (event.target === event.currentTarget) onClose(); }}>
    <section className="mc-dialog-panel remote-connection-dialog remote-connection-details" role="dialog" aria-modal="true" aria-label={connection.displayName}
      onKeyDown={event => {
        if (event.key !== "Escape" || event.defaultPrevented) return;
        if (isImeComposing(event)) { event.stopPropagation(); return; }
        event.preventDefault();
        event.stopPropagation();
        onClose();
      }}>
      <header><h3>{connection.displayName}</h3><div className="remote-connection-details-actions">
        {connection.kind === "ssh" && <button type="button" className="mc-icon-btn" aria-label={formatMessage({
          id: "settings.remoteConnections.editConnection",
          defaultMessage: locale === "en-US" ? "Edit connection" : "编辑连接",
        })} disabled={editDisabled} onClick={onEdit}><Pencil size={16} /></button>}
        <button type="button" className="mc-icon-btn" aria-label={formatMessage({
          id: "settings.remoteConnections.dialog.close",
          defaultMessage: locale === "en-US" ? "Close" : "关闭",
        })} onClick={onClose}><X size={16} /></button>
      </div></header>
      <div className="remote-connection-details-marker"><ConnectionMarker color={connection.color} defaultColor={defaultColor} size={28} /></div>
      <div className="remote-connection-details-kind"><span className="remote-connection-details-status" data-connected={connection.status === "connected"} role="img" aria-label={status} title={status} />{connection.kind === "wsl" ? "WSL" : "SSH"}</div>
      <dl className="remote-connection-details-fields">{fields.map(({ label, value }) => <div className="remote-connection-detail-row" key={label}>
        <dt>{label}</dt><dd>{value == null ? <span>—</span> : <button type="button" className="remote-connection-detail-value" aria-label={tr("复制 {label}", { label })} title={value} onClick={() => {
          void copyText(value, label).then(copied => { if (copied) pushToast(formatMessage({
            id: "settings.remoteConnections.details.copySuccess",
            defaultMessage: locale === "en-US" ? "Copied to clipboard" : "已复制到剪贴板",
          }), "info"); });
        }}>{value.trim() || "—"}</button>}</dd>
      </div>)}</dl>
      {typeof api.validatePath === "function" && (
        <div className="remote-connection-path-validator">
          <label htmlFor="remote-connection-validate-path">
            <span>{locale === "en-US" ? "Remote project path" : "远程项目路径校验"}</span>
          </label>
          <div className="remote-connection-path-validator-row">
            <input
              id="remote-connection-validate-path"
              value={remotePathInput}
              placeholder={connection.kind === "wsl" ? "/home/user/project" : "/path/to/project"}
              onChange={event => setRemotePathInput(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter" && !isImeComposing(event)) {
                  event.preventDefault();
                  void validateRemotePath();
                }
              }}
            />
            <button
              type="button"
              className="settings-action-button"
              disabled={validatingPath}
              onClick={() => void validateRemotePath()}
            >
              {locale === "en-US" ? "Validate" : "校验路径"}
            </button>
          </div>
          {pathValidation && (
            pathValidation.valid ? (
              <p className="remote-connection-path-feedback is-valid" data-path-validation="valid" role="status">
                {locale === "en-US"
                  ? `Valid path: ${pathValidation.normalizedPath || remotePathInput}`
                  : `路径有效：${pathValidation.normalizedPath || remotePathInput}`}
              </p>
            ) : (
              <p className="remote-connection-path-feedback is-invalid" data-path-validation="invalid" role="alert">
                {formatRemotePathValidationError(pathValidation, locale, formatMessage)}
              </p>
            )
          )}
        </div>
      )}
    </section>
  </div>, document.body);
}

function RemoteLoginDialog({ active = true, connection, busy, error, onClose, onRetry }: {
  active?: boolean;
  connection: ExtendedRemoteConnection;
  busy: boolean;
  error: string;
  onClose(): void;
  onRetry(): void;
}) {
  const { locale, formatMessage } = useI18n();
  const focus = useFocusTrap(active);
  useWorkbenchFocusGuard(active);
  useEscapeKey(() => { if (!busy) onClose(); }, active, focus);
  if (!active) return null;
  const cmd = remoteLoginCommand(connection);
  const loginTitle = formatMessage({
    id: "settings.remoteConnections.auth.title",
    defaultMessage: locale === "en-US" ? "Login required" : "需要登录",
  });
  return createPortal(<div ref={focus} className="mc-dialog-backdrop remote-connection-backdrop" onMouseDown={event => { if (event.target === event.currentTarget && !busy) onClose(); }}>
    <section
      className="mc-dialog-panel remote-connection-dialog remote-connection-login-dialog"
      role="dialog"
      aria-modal="true"
      aria-label={loginTitle}
      onKeyDown={event => {
        if (event.key !== "Escape" || event.defaultPrevented) return;
        if (isImeComposing(event)) { event.stopPropagation(); return; }
        event.preventDefault();
        event.stopPropagation();
        if (!busy) onClose();
      }}
    >
      <header>
        <h3>{loginTitle}</h3>
        <button type="button" className="mc-icon-btn" aria-label={formatMessage({
          id: "settings.remoteConnections.auth.closeIcon",
          defaultMessage: locale === "en-US" ? "Close" : "关闭",
        })} disabled={busy} onClick={onClose}><X size={16} /></button>
      </header>
      <p className="remote-connection-login-copy">
        {locale === "en-US"
          ? `Authenticate the MiniCode CLI on ${connection.displayName} to continue.`
          : `请在远程主机 ${connection.displayName} 上完成 MiniCode CLI 登录认证以继续连接。`}
      </p>
      <div className="remote-connection-inline-command">
        <code>{cmd}</code>
        <button
          type="button"
          className="settings-action-button"
          aria-label={locale === "en-US" ? "Copy login command" : "复制登录命令"}
          onClick={() => void copyText(cmd, locale === "en-US" ? "Login command" : "登录命令").then((copied) => {
            if (copied) pushToast(formatMessage({
              id: "settings.remoteConnections.details.copySuccess",
              defaultMessage: locale === "en-US" ? "Copied to clipboard" : "已复制到剪贴板",
            }), "info");
          })}
        >
          <Copy size={13} />
        </button>
      </div>
      {error && <p className="settings-note remote-connection-error" role="alert">{error}</p>}
      <footer>
        <button type="button" className="settings-action-button" disabled={busy} onClick={onClose}>{formatMessage({
          id: "settings.remoteConnections.dialog.cancel",
          defaultMessage: locale === "en-US" ? "Cancel" : "取消",
        })}</button>
        <button type="button" className="settings-action-button" data-primary="true" disabled={busy} onClick={onRetry}>
          {busy
            ? (locale === "en-US" ? "Checking…" : "正在验证…")
            : (locale === "en-US" ? "Retry connection" : "验证并连接")}
        </button>
      </footer>
    </section>
  </div>, document.body);
}

function SshDiscovery({ returnFocus, active = true, aliases, selectedAliases, refreshing, saving, error, onClose, onRefresh, onAddManually, onToggle, onSave }: {
  returnFocus?: RefObject<HTMLButtonElement>;
  active?: boolean; aliases: string[]; selectedAliases: string[]; refreshing: boolean; saving: boolean; error: string;
  onClose(): void; onRefresh(): void; onAddManually(): void; onToggle(alias: string): void; onSave(): void;
}) {
  const { locale, formatMessage } = useI18n();
  const focus = useFocusTrap(active, returnFocus);
  useWorkbenchFocusGuard(active);
  useEscapeKey(() => { if (!saving) onClose(); }, active, focus);
  if (!active) return null;
  const discoveryTitle = formatMessage({
    id: "settings.remoteConnections.discoveryDialog.title",
    defaultMessage: locale === "en-US" ? "Add SSH Connection" : "添加 SSH 连接",
  });
  return createPortal(<div ref={focus} className="mc-dialog-backdrop remote-connection-backdrop" data-dialog-variant="default" onMouseDown={event => { if (event.target === event.currentTarget) onClose(); }}>
    <form className="mc-dialog-panel remote-connection-dialog remote-connection-discovery" role="dialog" tabIndex={-1} aria-modal="true" aria-label={discoveryTitle}
      onKeyDown={event => {
        if (event.key !== "Escape" || event.defaultPrevented) return;
        if (isImeComposing(event)) { event.stopPropagation(); return; }
        event.preventDefault();
        event.stopPropagation();
        if (!saving) onClose();
      }} onSubmit={event => { event.preventDefault(); if (active && !saving) onSave(); }}>
      <header><h3>{discoveryTitle}</h3></header>
      <div className="remote-connection-discovery-body">
        <div className="remote-connection-discovery-list">
          {aliases.length === 0 ? <p className="remote-connection-discovery-empty">{formatMessage({
            id: "settings.remoteConnections.discoveryDialog.empty",
            defaultMessage: locale === "en-US" ? "No SSH connections found" : "未发现 SSH 连接",
          })}</p> : aliases.map(alias => {
            const checked = selectedAliases.includes(alias);
            return <div key={alias} className="remote-connection-discovery-row" role="presentation"
              onClick={saving ? undefined : () => onToggle(alias)}>
              <SettingsLaptopIcon />
              <span>{alias}</span>
              <div className="remote-connection-discovery-control">
                <button type="button" role="checkbox" aria-label={formatMessage({
                  id: "settings.remoteConnections.discoveryDialog.toggleSelection",
                  defaultMessage: locale === "en-US" ? "Select {connectionName}" : "选择 {connectionName}",
                }, { connectionName: alias })}
                  aria-checked={checked} disabled={saving}
                  onKeyDown={event => { if (event.key === "Enter") event.preventDefault(); }}
                  onClick={event => { event.stopPropagation(); onToggle(alias); }}>
                  {checked && <CheckmarkBold size={12} aria-hidden="true" />}
                </button>
              </div>
            </div>;
          })}
        </div>
      </div>
      {error && <p className="settings-note remote-connection-error" role="alert">{error}</p>}
      <footer>
        <button type="button" className="mc-icon-btn" aria-label={formatMessage({
          id: "settings.remoteConnections.discoveryDialog.refresh",
          defaultMessage: locale === "en-US" ? "Refresh" : "刷新",
        })} disabled={refreshing || saving} aria-busy={refreshing}
          onClick={event => {
            // Disabling the active refresh button must not strand focus on the document body.
            event.currentTarget.form?.focus({ preventScroll: true });
            onRefresh();
          }}>
          {refreshing ? <span className="settings-refresh-spinner"><SettingsSourceIcon icon="spinner" size={12} /></span>
            : <SettingsSourceIcon icon="discoveryRefresh" size={20} />}
        </button>
        <button type="button" className="remote-connection-add-manually" onClick={onAddManually}>{formatMessage({
          id: "settings.remoteConnections.discoveryDialog.addManually",
          defaultMessage: locale === "en-US" ? "Add manually" : "手动添加",
        })}</button>
        <button type="submit" className="settings-action-button" data-primary="true" disabled={saving || !aliases.some(alias => selectedAliases.includes(alias))}>{formatMessage({
          id: "settings.remoteConnections.discoveryDialog.save",
          defaultMessage: locale === "en-US" ? "Add" : "添加",
        })}</button>
      </footer>
      <button type="button" className="mc-icon-btn" aria-label={formatMessage({
        id: "settings.remoteConnections.dialog.close",
        defaultMessage: locale === "en-US" ? "Close" : "关闭",
      })} onClick={onClose}><SettingsHotkeySourceIcon icon="close" /></button>
    </form>
  </div>, document.body);
}

function ConnectionMarker({ color, defaultColor, size = 20 }: { color?: RemoteConnectionColor | null; defaultColor: string; size?: number }) {
  const variant = useAppStore(state => state.resolvedTheme);
  return <Monitor size={size} aria-hidden="true" style={{ color: color && color !== "black" ? PROJECT_COLORS[color][variant === "light" ? 0 : 1] : defaultColor }} />;
}

// Tb83 embeds an aligned modal popover. JeMd exposes eight buttons in one
// focus loop, with the default color first even when another color is active.
const connectionColors = ["black", "red", "orange", "yellow", "green", "blue", "purple", "pink"] as const;

function ConnectionColorPicker({ color, defaultColor, disabled, onChange }: { color?: RemoteConnectionColor | null; defaultColor: string; disabled: boolean; onChange(value: RemoteConnectionColor | null): void }) {
  const { formatMessage } = useI18n();
  const index = useAppStore(state => state.resolvedTheme === "light" ? 0 : 1);
  const trigger = useRef<HTMLButtonElement>(null);
  const [shown, setShown] = useState(false);
  const open = shown && !disabled;
  const id = useId();
  const label = formatMessage({ id: "codex.remoteHostColorPicker.pickerAriaLabel" });
  const close = () => setShown(false);
  const popover = useFocusTrap(open, trigger);
  useWorkbenchFocusGuard(open);
  useEscapeKey(close, open, popover);
  useEffect(() => { if (disabled) setShown(false); }, [disabled]);
  useLayoutEffect(() => {
    const button = trigger.current;
    const panel = popover.current;
    if (!open || !button || !panel) return;
    const place = () => {
      const anchor = button.getBoundingClientRect();
      const { width, height } = panel.getBoundingClientRect();
      const below = anchor.bottom + 5;
      const top = below + height <= window.innerHeight - 6 ? below : anchor.top - height - 5;
      const left = Math.max(6, Math.min(anchor.left, window.innerWidth - width - 6));
      const dpr = window.devicePixelRatio || 1;
      const snap = (px: number) => Math.round(px * dpr) / dpr;
      panel.style.transform = "translate(" + snap(left) + "px, " + snap(Math.max(6, top)) + "px)";
    };
    place();
    window.addEventListener("resize", place);
    window.addEventListener("scroll", place, true);
    return () => {
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", place, true);
    };
  }, [open, popover]);
  return <>
    <Tip content={open ? null : label}>
      <button ref={trigger} type="button" className="settings-action-button remote-connection-color-trigger" aria-label={label}
        aria-haspopup="dialog" aria-expanded={open} aria-controls={open ? id : undefined} disabled={disabled} onClick={() => setShown(!open)}>
        <BrowserLinkIcon size={16} aria-hidden="true" style={{ color: color && color !== "black" ? PROJECT_COLORS[color][index] : defaultColor }} />
      </button>
    </Tip>
    {open && createPortal(<div className="remote-connection-color-backdrop" onMouseDown={event => {
      if (event.target === event.currentTarget) { event.preventDefault(); close(); }
    }}>
      <div ref={popover} role="dialog" aria-modal="true" id={id} aria-labelledby={id + "-title"} className="remote-connection-color-menu"
        onKeyDown={event => {
          if (event.key !== "Escape") return;
          event.stopPropagation();
          if (event.defaultPrevented || isImeComposing(event)) return;
          event.preventDefault(); close();
        }}>
        <div id={id + "-title"}>{formatMessage({ id: "codex.remoteHostColorPicker.title" })}</div>
        <div role="group" aria-label={formatMessage({ id: "codex.remoteHostColorPicker.colors" })}>
          {/* Move focus before the next animation frame so a fast Escape belongs to the picker. */}
          {connectionColors.map(value => <button key={value} type="button" autoFocus={value === "black"} aria-pressed={(color ?? "black") === value}
            aria-label={value === "black" ? formatMessage({ id: "codex.remoteHostColorPicker.reset" }) : formatMessage({ id: "codex.projectAppearance.color.option.aria_label" }, {
              colorName: formatMessage({ id: "codex.projectAppearance.color.option." + value }),
            })}
            onClick={() => { onChange(value === "black" ? null : value); close(); }}>
            <span aria-hidden="true" className="remote-connection-color-swatch" data-color={value} style={value === "black" ? { backgroundColor: defaultColor } : { color: PROJECT_COLORS[value][index] }} />
          </button>)}
        </div>
      </div>
    </div>, document.body)}
  </>;
}

function ConnectionEditor({ returnFocus, active = true, mode, draft, connections, saving, error, onClearError, onClose, onSave }: {
  returnFocus?: RefObject<HTMLButtonElement>;
  connections: RemoteDesktopConnection[];
  active?: boolean; mode: "add" | "edit"; draft: RemoteDesktopConnection; saving: boolean; error: string;
  onClearError(): void; onClose(): void; onSave(value: RemoteDesktopConnection): void;
}) {
  const { t: tr, locale, formatMessage } = useI18n();
  const discovered = draft.source === "discovered";
  const [name, setName] = useState(draft.displayName), [host, setHost] = useState((discovered ? draft.alias : draft.sshHost) || ""), [port, setPort] = useState(draft.sshPort?.toString() || "");
  const [identity, setIdentity] = useState(draft.identity || ""), [auth, setAuth] = useState(draft.identity ? "identity" : "default");
  const [color, setColor] = useState(draft.color);
  // m1OG previews a new managed host without changing the saved rows.
  const defaultColor = useMemo(() => remoteHostColors([...connections.map(host => host.id), draft.id])[draft.id], [connections, draft.id]);
  const [submissionAttempts, setSubmissionAttempts] = useState(0);
  const panel = useRef<HTMLDivElement>(null);
  const body = useRef<HTMLFormElement>(null);
  useLayoutEffect(() => {
    if (active && panel.current && body.current) return observeDialogHeight(panel.current, body.current);
  }, [active]);
  const focus = useFocusTrap(active, returnFocus);
  useWorkbenchFocusGuard(active);
  useEscapeKey(() => { if (!saving) onClose(); }, active, focus);
  if (!active) return null;

  // gAjp.S and xupO in the desktop remote connection editor. Keep the port
  // as text until the exact draft that passed validation is submitted.
  const trimmedName = name.trim();
  const trimmedHost = host.trim();
  const trimmedPort = port.trim();
  const errors: string[] = [];
  if (!trimmedName) errors.push(formatMessage({ id: "settings.remoteConnections.dialog.field.displayName.error" }));
  if (!trimmedHost) errors.push(formatMessage({ id: "settings.remoteConnections.dialog.field.sshHost.error" }));
  else if (!discovered && trimmedHost.startsWith("-")) errors.push(tr("SSH 主机名不能以短横线开头"));
  if (!discovered && trimmedPort) {
    if (!/^\d+$/.test(trimmedPort)) {
      errors.push(formatMessage({ id: "settings.remoteConnections.dialog.field.sshPort.intError" }));
    } else {
      const numericPort = Number(trimmedPort);
      if (!Number.isSafeInteger(numericPort) || numericPort < 1 || numericPort > 65535) {
        errors.push(formatMessage({ id: "settings.remoteConnections.dialog.field.sshPort.rangeError" }));
      }
    }
  }
  if (!discovered && auth === "identity" && !identity.trim()) {
    errors.push(formatMessage({ id: "settings.remoteConnections.dialog.field.identity.error" }));
  }
  if (connections.some(connection => (mode === "add" || connection.id !== draft.id) && connection.displayName.trim() === trimmedName)) {
    errors.push(formatMessage({ id: "settings.remoteConnections.dialog.field.displayName.duplicateError" }));
  }

  const clearSaveError = () => { if (error) onClearError(); };
  const submit = () => {
    if (saving) return;
    setSubmissionAttempts(count => count + 1);
    if (errors.length) return;
    if (discovered) {
      onSave({ ...draft, displayName: trimmedName, color });
      return;
    }
    onSave({
      ...draft,
      source: "manual",
      alias: undefined,
      displayName: trimmedName,
      color,
      sshHost: trimmedHost,
      sshPort: trimmedPort ? Number(trimmedPort) : null,
      identity: auth === "identity" ? identity.trim() : null,
    });
  };
  const showValidation = !saving && submissionAttempts > 0 && errors.length > 0;
  const editorTitle = formatMessage({
    id: mode === "add" ? "settings.remoteConnections.dialog.addTitle" : "settings.remoteConnections.dialog.editTitle",
    defaultMessage: locale === "en-US"
      ? (mode === "add" ? "Add SSH connection" : "Edit connection")
      : (mode === "add" ? "添加 SSH 连接" : "编辑连接"),
  });
  const portLabel = formatMessage({
    id: "settings.remoteConnections.dialog.field.sshPort",
    defaultMessage: locale === "en-US" ? "SSH port" : "SSH 端口",
  });
  return createPortal(<div ref={focus} className="mc-dialog-backdrop remote-connection-backdrop" data-dialog-variant="default" onMouseDown={event => { if (event.target === event.currentTarget && !saving) onClose(); }}>
    <div ref={panel} className="mc-dialog-panel remote-connection-dialog remote-connection-editor" data-mode={mode} role="dialog" aria-modal="true" aria-label={editorTitle} onKeyDown={event => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      if (isImeComposing(event)) { event.stopPropagation(); return; }
      event.preventDefault();
      event.stopPropagation();
      if (!saving) onClose();
    }}>
      <form ref={body} noValidate onSubmit={event => { event.preventDefault(); submit(); }}>
        <header><h3>{editorTitle}</h3></header>
        {showValidation && <div key={submissionAttempts} role="alert" className="remote-connection-validation">
          {errors.map(message => <div key={message}>{message}</div>)}
        </div>}
        <div className="remote-connection-editor-fields">
          <div className="remote-connection-name-field"><label className={mode === "edit" ? "sr-only" : undefined} htmlFor="remote-connection-display-name">{formatMessage({
            id: "settings.remoteConnections.dialog.field.displayName",
            defaultMessage: locale === "en-US" ? "Display name" : "显示名称",
          })}</label><div className="remote-connection-name-input"><ConnectionColorPicker color={color} defaultColor={defaultColor} disabled={saving} onChange={setColor} /><input id="remote-connection-display-name" required autoFocus={mode === "add"} disabled={saving} value={name} onChange={event => { setName(event.target.value); clearSaveError(); }} /></div></div>
          <label><span>{formatMessage({ id: discovered ? "settings.remoteConnections.dialog.field.alias" : "settings.remoteConnections.dialog.field.sshHost" })}</span><input required disabled={saving || discovered} value={host} onChange={event => { setHost(event.target.value); clearSaveError(); }} placeholder={discovered ? undefined : formatMessage({ id: "settings.remoteConnections.dialog.field.sshHost.placeholder" })} /></label>
          {!discovered && <label><span>{portLabel} <span className="remote-connection-field-optional">{formatMessage({
            id: "settings.remoteConnections.dialog.field.optional",
            defaultMessage: locale === "en-US" ? "(optional)" : "（可选）",
          })}</span></span><input aria-label={portLabel} type="text" disabled={saving} value={port} onChange={event => { setPort(event.target.value); clearSaveError(); }} /></label>}
          {!discovered && <div className="remote-connection-auth-method" role="group" aria-label={formatMessage({ id: "settings.remoteConnections.dialog.authMode.ariaLabel" })}><button type="button" aria-pressed={auth === "default"} disabled={saving} onClick={() => { setAuth("default"); clearSaveError(); }}>{formatMessage({ id: "settings.remoteConnections.dialog.authMode.none" })}</button><button type="button" aria-pressed={auth === "identity"} disabled={saving} onClick={() => { setAuth("identity"); clearSaveError(); }}>{formatMessage({
            id: "settings.remoteConnections.dialog.authMode.identity",
            defaultMessage: locale === "en-US" ? "Identity" : "身份文件",
          })}</button></div>}
          {!discovered && auth === "identity" && <label><span>{formatMessage({
            id: "settings.remoteConnections.dialog.field.identity",
            defaultMessage: locale === "en-US" ? "Identity file path" : "身份文件路径",
          })}</span><input required disabled={saving} value={identity} onChange={event => { setIdentity(event.target.value); clearSaveError(); }} /></label>}
        </div>
        {!showValidation && error && <p className="settings-note" role="alert">{error}</p>}
        <footer><button type="button" className="settings-action-button" disabled={saving} onClick={onClose}>{formatMessage({
          id: "settings.remoteConnections.dialog.cancel",
          defaultMessage: locale === "en-US" ? "Cancel" : "取消",
        })}</button><button type="submit" className="settings-action-button" data-primary="true" disabled={saving}>{saving ? tr("正在保存…") : formatMessage({
          id: "settings.remoteConnections.dialog.apply",
          defaultMessage: locale === "en-US" ? "Save" : "保存",
        })}</button></footer>
      </form>
      <button type="button" className="mc-icon-btn" aria-label={formatMessage({
        id: "settings.remoteConnections.dialog.close",
        defaultMessage: locale === "en-US" ? "Close" : "关闭",
      })} disabled={saving} onClick={onClose}><SettingsHotkeySourceIcon icon="close" /></button>
    </div>
  </div>, document.body);
}
