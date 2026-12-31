import { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { X } from "../lib/icons";
import { useFocusTrap } from "../hooks/useFocusTrap";
import { useWorkbenchFocusGuard } from "../hooks/useWorkbenchFocusGuard";
import { AppLanguageBridge, useI18n, translateApp } from "../i18n";
import { apiBase, authHeaders, fetchWithTimeout } from "../protocol/api";
import "./FolderTrustDialog.css";

export type FolderTrustDecision = "trust" | "restricted" | "cancel";

export interface FolderTrustDialogOptions {
  /** Primary folder path (kept for existing callers that pass a single path). */
  folderPath?: string;
  /** Multiple folders share one consent dialog (Codex ProjectFolderConsentDialog). */
  folders?: string[];
  hostName?: string;
  /** Explicit `[projects.<path>].trust_level = "untrusted"` in config.toml. */
  explicitlyUntrusted?: boolean;
  reason?: string;
}

// Codex 932800 ProjectFolderConsentDialog copy. The app name is adapted to
// MiniCode; all titles/descriptions/actions mirror the Codex message ids and
// plural branches.
function consentCopy(locale: string, count: number, untrusted: boolean) {
  const isEn = locale === "en-US";
  const one = count === 1;
  if (untrusted) {
    return {
      title: isEn
        ? (one ? "This folder is marked untrusted" : "These folders are marked untrusted")
        : "以下文件夹已标记为不受信任",
      description: isEn
        ? (one
          ? "This folder is marked untrusted in config.toml. MiniCode will keep it restricted and will not run project code automatically."
          : "These folders are marked untrusted in config.toml. MiniCode will keep them restricted and will not run project code automatically.")
        : (one
          ? "此文件夹已在 config.toml 中被标记为不受信任。MiniCode 会继续对其施加限制，不会自动运行项目代码。"
          : "文件夹已在 config.toml 中被标记为不受信任。MiniCode 会继续对其施加限制，不会自动运行项目代码。"),
      confirm: isEn ? "Open restricted" : "以受限模式打开",
    };
  }
  return {
    title: isEn
      ? (one ? "Trust this folder?" : "Trust these folders?")
      : (one ? "信任此文件夹吗？" : "信任这些文件夹吗？"),
    description: isEn
      ? (one
        ? "MiniCode can read, edit, and execute files here. Folder settings can also run code automatically, even without a model request. Continue only if you trust these files."
        : "MiniCode can read, edit, and run files in these folders. Folder settings can also run code automatically, even without a model request. Continue only if you trust every folder listed.")
      : (one
        ? "MiniCode 可以读取、编辑和运行此处的文件。即使模型未发出请求，文件夹设置也可能触发代码自动运行。请仅在你信任这些文件时继续。"
        : "MiniCode 可以读取、编辑和运行这些文件夹中的文件。即使模型未发出请求，文件夹设置也可能触发代码自动运行。请仅在你信任列出的每个文件夹时继续。"),
    confirm: isEn ? (one ? "Trust folder" : "Trust folders") : "信任文件夹",
  };
}

async function readExplicitlyUntrusted(folderPath: string): Promise<boolean> {
  try {
    const url = new URL("/api/workspace/trust-state", apiBase());
    url.searchParams.set("path", folderPath);
    const response = await fetchWithTimeout(url, { headers: authHeaders() });
    if (!response.ok) return false;
    const payload = await response.json() as { trustLevel?: string | null };
    return payload.trustLevel === "untrusted";
  } catch {
    return false;
  }
}

export function FolderTrustDialog({
  folderPath,
  folders,
  hostName,
  explicitlyUntrusted,
  reason,
  onDecision,
}: FolderTrustDialogOptions & { onDecision: (decision: FolderTrustDecision) => void }) {
  const { locale, formatMessage } = useI18n();
  const focusRef = useFocusTrap(true);
  useWorkbenchFocusGuard(true);
  const paths = (folders && folders.length > 0 ? folders : folderPath ? [folderPath] : []).filter(Boolean);
  const key = JSON.stringify(paths);
  const [resolved, setResolved] = useState<{ key: string; untrusted: boolean }>();
  const checking = explicitlyUntrusted === undefined && paths.length > 0 && resolved?.key !== key;
  const untrusted = explicitlyUntrusted ?? (resolved?.key === key && resolved.untrusted);

  useEffect(() => {
    if (explicitlyUntrusted !== undefined || !paths.length) return;
    let active = true;
    // Never offer a trust grant while a selected folder may still resolve to restricted.
    void Promise.all(paths.map(readExplicitlyUntrusted)).then(results => {
      if (active) setResolved({ key, untrusted: results.some(Boolean) });
    });
    return () => { active = false; };
  }, [explicitlyUntrusted, key]);

  const copy = consentCopy(locale, paths.length, untrusted);
  const showList = untrusted ? paths.length > 1 || Boolean(hostName) : true;

  return (
    <div
      ref={focusRef}
      className="mc-folder-trust-backdrop"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onDecision("cancel");
      }}
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          onDecision("cancel");
        }
      }}
    >
      <form
        className="mc-folder-trust-dialog"
        role="dialog"
        aria-modal="true"
        aria-label={copy.title}
        tabIndex={-1}
        onSubmit={(event) => {
          event.preventDefault();
          if (!checking) onDecision(untrusted ? "restricted" : "trust");
        }}
      >
        <header className="mc-folder-trust-header">
          <h2>{copy.title}</h2>
          <button
            type="button"
            className="mc-folder-trust-close"
            aria-label={formatMessage({ id: "codex.dialog.closeButton", defaultMessage: "Close dialog" })}
            onClick={() => onDecision("cancel")}
          >
            <X size={20} aria-hidden="true" />
          </button>
        </header>

        <div className="mc-folder-trust-body">
          {hostName && <p className="mc-folder-trust-path">{hostName}</p>}
          {showList && (
            <ul className="mc-folder-trust-list" data-testid="folder-consent-list">
              {paths.map((item) => (
                <li key={item} title={item}>{item}</li>
              ))}
            </ul>
          )}
          <p className="mc-folder-trust-copy">{copy.description}</p>
          {reason && <p role="alert" className="mc-folder-trust-reason">{reason}</p>}
        </div>

        <footer className="mc-folder-trust-footer">
          <button
            type="submit"
            className="mc-folder-trust-btn"
            data-primary="true"
            data-testid="folder-consent-confirm"
            disabled={checking}
          >
            <span>{copy.confirm}</span>
          </button>
          <button
            type="button"
            className="mc-folder-trust-btn"
            data-testid="folder-consent-cancel"
            onClick={() => onDecision("cancel")}
          >
            {formatMessage({ id: "projectSetup.consent.cancel", defaultMessage: "Cancel" })}
          </button>
        </footer>
      </form>
    </div>
  );
}

export function showFolderTrustDialog(options: FolderTrustDialogOptions): Promise<FolderTrustDecision> {
  return new Promise((resolve) => {
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    let settled = false;
    const finish = (decision: FolderTrustDecision) => {
      if (settled) return;
      settled = true;
      root.unmount();
      container.remove();
      resolve(decision);
    };
    root.render(
      <AppLanguageBridge>
        <FolderTrustDialog {...options} onDecision={finish} />
      </AppLanguageBridge>,
    );
  });
}

/** Toast helper for the restricted-mode branch shared by trust surfaces. */
export function restrictedTrustMessage(folderPath: string): string {
  return translateApp("已保持受限只读模式：{path} 未被加入信任列表，不会自动加载项目钩子或脚本。", { path: folderPath });
}
