import { useCallback, useEffect, useState } from "react";
import { ArrowLeft, FolderOpen, Puzzle, RefreshCw, ShieldAlert, Trash2 } from "../lib/icons";
import { useI18n } from "../i18n";
import {
  desktop,
  type BrowserExtensionsSnapshot,
  type ManagedBrowserExtension,
} from "../desktop/runtime";
import { pushToast } from "./ToastContainer";

export function BrowserExtensionsSettings({ onBack }: { onBack: () => void }) {
  const { t, locale } = useI18n();
  const isEn = locale === "en-US";
  const api = desktop()?.embeddedBrowser;
  const hasExtensionsIpc = Boolean(api && typeof api.listExtensions === "function");

  const [snapshot, setSnapshot] = useState<BrowserExtensionsSnapshot | null>(null);
  const [loading, setLoading] = useState(hasExtensionsIpc);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [manualPath, setManualPath] = useState("");
  const [error, setError] = useState("");

  useEffect(() => {
    if (!hasExtensionsIpc) onBack();
  }, [hasExtensionsIpc, onBack]);

  const refresh = useCallback(async () => {
    const listFn = desktop()?.embeddedBrowser?.listExtensions;
    if (!listFn) return;
    setLoading(true);
    setError("");
    try {
      const next = await listFn();
      if (next && typeof next === "object") {
        setSnapshot(next);
      }
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!hasExtensionsIpc) return;
    let alive = true;
    const browserApi = desktop()?.embeddedBrowser;
    void refresh();
    const unsub = browserApi?.onExtensionsChanged?.((next) => {
      if (alive && next && typeof next === "object") {
        setSnapshot(next);
      }
    });
    return () => {
      alive = false;
      unsub?.();
    };
  }, [hasExtensionsIpc, refresh]);

  if (!hasExtensionsIpc) return null;

  const loadFromPath = async (rawPath: string) => {
    const trimmed = rawPath.trim();
    if (!trimmed) return;
    const loadFn = desktop()?.embeddedBrowser?.loadExtension;
    if (!loadFn) return;
    setBusyId("__load__");
    setError("");
    try {
      // Security: NEVER pass allowFileAccess; main process strictly rejects allowFileAccess: true.
      const res = await loadFn({ path: trimmed });
      if (res && Array.isArray(res.extensions)) {
        setSnapshot({ supported: res.supported, toolbarVisible: res.toolbarVisible, extensions: res.extensions });
      } else {
        await refresh();
      }
      setManualPath("");
      if (res?.warning) {
        pushToast(res.warning, "info");
      } else {
        pushToast(
          isEn
            ? `Loaded extension${res?.extension?.name ? `: ${res.extension.name}` : ""}`
            : `已加载扩展程序${res?.extension?.name ? `：${res.extension.name}` : ""}`,
          "success",
        );
      }
    } catch (reason) {
      const msg = reason instanceof Error ? reason.message : String(reason);
      setError(msg);
      pushToast(msg, "error");
    } finally {
      setBusyId(null);
    }
  };

  const handlePickUnpacked = async () => {
    const pick = desktop()?.pickDirectory;
    if (!pick) return;
    setBusyId("__pick__");
    setError("");
    try {
      const selected = await pick();
      if (selected) {
        await loadFromPath(selected);
      }
    } catch (reason) {
      const msg = reason instanceof Error ? reason.message : String(reason);
      setError(msg);
      pushToast(msg, "error");
    } finally {
      setBusyId(null);
    }
  };

  const handleToggleEnabled = async (ext: ManagedBrowserExtension) => {
    const fn = desktop()?.embeddedBrowser?.setExtensionEnabled;
    if (!fn) return;
    setBusyId(ext.id);
    setError("");
    try {
      const res = await fn({ id: ext.id, enabled: !ext.enabled });
      if (res && Array.isArray(res.extensions)) {
        setSnapshot({ supported: res.supported, toolbarVisible: res.toolbarVisible, extensions: res.extensions });
      } else await refresh();
    } catch (reason) {
      const msg = reason instanceof Error ? reason.message : String(reason);
      setError(msg);
      pushToast(msg, "error");
    } finally {
      setBusyId(null);
    }
  };

  const handleRemove = async (ext: ManagedBrowserExtension) => {
    const fn = desktop()?.embeddedBrowser?.removeExtension;
    if (!fn) return;
    setBusyId(ext.id);
    setError("");
    try {
      const res = await fn({ id: ext.id });
      if (res && Array.isArray(res.extensions)) {
        setSnapshot({ supported: res.supported, toolbarVisible: res.toolbarVisible, extensions: res.extensions });
      } else await refresh();
      pushToast(isEn ? `Removed ${ext.name}` : `已移除扩展程序「${ext.name}」`, "success");
    } catch (reason) {
      const msg = reason instanceof Error ? reason.message : String(reason);
      setError(msg);
      pushToast(msg, "error");
    } finally {
      setBusyId(null);
    }
  };

  const handleToggleToolbar = async () => {
    const fn = desktop()?.embeddedBrowser?.setExtensionsToolbarVisible;
    if (!fn || !snapshot) return;
    setBusyId("__toolbar__");
    setError("");
    try {
      const res = await fn({ visible: !snapshot.toolbarVisible });
      if (res && Array.isArray(res.extensions)) {
        setSnapshot({ supported: res.supported, toolbarVisible: res.toolbarVisible, extensions: res.extensions });
      } else await refresh();
    } catch (reason) {
      const msg = reason instanceof Error ? reason.message : String(reason);
      setError(msg);
      pushToast(msg, "error");
    } finally {
      setBusyId(null);
    }
  };

  const extensions = snapshot?.extensions ?? [];

  return (
    <div className="settings-browser-settings" data-browser-extensions-settings="true">
      <div className="settings-browser-breadcrumb" style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, marginBottom: 12 }}>
        <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
          <button
            type="button"
            className="settings-action-button"
            aria-label={isEn ? "Back to browser settings" : "返回浏览器设置"}
            onClick={onBack}
          >
            <ArrowLeft size={14} aria-hidden="true" />
            <span>{t("浏览器")}</span>
          </button>
          <span aria-hidden="true">/</span>
          <strong>{t("扩展程序")}</strong>
        </div>
        <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
          <button
            type="button"
            className="settings-action-button"
            disabled={loading || busyId !== null}
            onClick={() => void refresh()}
            aria-label={isEn ? "Refresh extensions" : "刷新扩展列表"}
          >
            <RefreshCw size={13} />
          </button>
          <button
            type="button"
            className="settings-action-button"
            disabled={busyId !== null}
            onClick={() => void handlePickUnpacked()}
          >
            <FolderOpen size={13} aria-hidden="true" />
            <span>{isEn ? "Load unpacked extension" : "加载已解压的扩展程序"}</span>
          </button>
        </div>
      </div>

      {snapshot && !snapshot.supported && (
        <div className="settings-card" role="status" data-extensions-unsupported="true" style={{ padding: "10px 12px", marginBottom: 12, display: "flex", alignItems: "center", gap: 8 }}>
          <ShieldAlert size={15} aria-hidden="true" />
          <span>
            {isEn
              ? "This desktop runtime does not expose Electron session extensions loading; metadata is stored locally only."
              : "当前桌面运行时暂未暴露 Electron 扩展会话加载接口，扩展元数据仅在本地记录。"}
          </span>
        </div>
      )}

      {error && <p role="alert">{error}</p>}

      <section className="settings-group settings-browser-group">
        <div className="settings-card">
          <div className="settings-row">
            <div className="settings-row-copy">
              <div className="settings-row-title">{isEn ? "Show extensions in browser toolbar" : "在浏览器工具栏显示扩展图标"}</div>
              <div className="settings-row-description">
                {isEn
                  ? "Keep loaded extensions accessible from the embedded browser toolbar."
                  : "在内置浏览器工具栏中显示已启用的扩展入口。"}
              </div>
            </div>
            <button
              type="button"
              className="settings-toggle"
              role="switch"
              aria-label={isEn ? "Show extensions in browser toolbar" : "在浏览器工具栏显示扩展图标"}
              aria-checked={snapshot?.toolbarVisible !== false}
              data-active={snapshot?.toolbarVisible !== false}
              disabled={!snapshot || busyId !== null}
              onClick={() => void handleToggleToolbar()}
            >
              <span />
            </button>
          </div>

          <form
            className="settings-row"
            onSubmit={(event) => {
              event.preventDefault();
              void loadFromPath(manualPath);
            }}
          >
            <div className="settings-row-copy" style={{ flex: 1 }}>
              <div className="settings-row-title">{isEn ? "Install from unpacked directory" : "从本地目录安装（Manifest V2/V3）"}</div>
              <div className="settings-row-description">
                {isEn
                  ? "Select or enter an unpacked directory containing manifest.json. Local file:// access is always disabled for safety."
                  : "选择或输入包含 manifest.json 的已解压扩展目录；出于安全策略始终禁用 file:// 文件访问权限。"}
              </div>
              <div style={{ display: "flex", gap: 8, marginTop: 8 }}>
                <input
                  type="text"
                  value={manualPath}
                  onChange={(event) => setManualPath(event.target.value)}
                  placeholder={isEn ? "/path/to/unpacked-extension" : "/path/to/已解压扩展目录"}
                  aria-label={isEn ? "Unpacked extension directory path" : "扩展目录路径"}
                  disabled={busyId !== null}
                  style={{ flex: 1 }}
                />
                <button
                  type="submit"
                  className="settings-action-button"
                  disabled={!manualPath.trim() || busyId !== null}
                >
                  {isEn ? "Load" : "加载"}
                </button>
              </div>
            </div>
          </form>
        </div>
      </section>

      <section className="settings-group settings-browser-group" data-browser-extensions-list="true">
        <h3 className="settings-group-title">
          {isEn ? `Installed extensions (${extensions.length})` : `已安装的扩展程序（${extensions.length}）`}
        </h3>
        <div className="settings-card">
          {loading && extensions.length === 0 ? (
            <div className="settings-row">
              <div className="settings-row-description">{isEn ? "Loading extensions…" : "正在读取扩展程序列表…"}</div>
            </div>
          ) : extensions.length === 0 ? (
            <div className="settings-row">
              <div className="settings-row-copy" style={{ display: "flex", alignItems: "center", gap: 8 }}>
                <Puzzle size={16} aria-hidden="true" />
                <div>
                  <div className="settings-row-title">{isEn ? "No extensions installed" : "暂未安装任何浏览器扩展"}</div>
                  <div className="settings-row-description">
                    {isEn
                      ? "Click “Load unpacked extension” above to add a Chrome-compatible unpacked extension."
                      : "点击上方「加载已解压的扩展程序」以添加兼容的未打包浏览器扩展。"}
                  </div>
                </div>
              </div>
            </div>
          ) : (
            extensions.map((ext) => (
              <div key={ext.id} className="settings-row" data-extension-id={ext.id}>
                <div className="settings-row-copy">
                  <div className="settings-row-title" style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                    <Puzzle size={14} aria-hidden="true" />
                    <span>{ext.name}</span>
                    {ext.version && <small>v{ext.version}</small>}
                    {ext.loaded && (
                      <span className="settings-badge" data-extension-loaded="true">
                        {isEn ? "Active" : "已加载"}
                      </span>
                    )}
                  </div>
                  {ext.description && <div className="settings-row-description">{ext.description}</div>}
                  {ext.path && (
                    <div className="settings-row-description">
                      <span className="settings-path-description">{ext.path}</span>
                    </div>
                  )}
                  {Array.isArray(ext.permissions) && ext.permissions.length > 0 && (
                    <div className="settings-row-description" style={{ display: "flex", flexWrap: "wrap", gap: 4, marginTop: 4 }}>
                      {ext.permissions.map((perm) => (
                        <code key={perm} style={{ fontSize: 11 }}>{perm}</code>
                      ))}
                    </div>
                  )}
                </div>
                <div className="settings-row-control" style={{ display: "flex", alignItems: "center", gap: 8 }}>
                  <button
                    type="button"
                    className="settings-toggle"
                    role="switch"
                    aria-label={isEn ? `Toggle ${ext.name}` : `启用扩展 ${ext.name}`}
                    aria-checked={ext.enabled}
                    data-active={ext.enabled}
                    disabled={busyId !== null}
                    onClick={() => void handleToggleEnabled(ext)}
                  >
                    <span />
                  </button>
                  <button
                    type="button"
                    className="settings-action-button"
                    aria-label={isEn ? `Remove ${ext.name}` : `移除扩展 ${ext.name}`}
                    disabled={busyId !== null}
                    onClick={() => void handleRemove(ext)}
                  >
                    <Trash2 size={13} aria-hidden="true" />
                    <span>{isEn ? "Remove" : "移除"}</span>
                  </button>
                </div>
              </div>
            ))
          )}
        </div>
      </section>
    </div>
  );
}
