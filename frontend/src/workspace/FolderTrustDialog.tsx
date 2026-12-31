import { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { useFocusTrap } from "../hooks/useFocusTrap";
import { useWorkbenchFocusGuard } from "../hooks/useWorkbenchFocusGuard";
import { AppLanguageBridge, useI18n, translateApp } from "../i18n";
import { readSourceState } from "./folder-trust-state";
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

export function FolderTrustDialog({
  folderPath,
  folders,
  hostName,
  explicitlyUntrusted,
  reason,
  onDecision,
}: FolderTrustDialogOptions & { onDecision: (decision: FolderTrustDecision) => void }) {
  const { formatMessage } = useI18n();
  const focusRef = useFocusTrap(true);
  useWorkbenchFocusGuard(true);
  const paths = (folders?.length ? folders : folderPath ? [folderPath] : []).filter(Boolean);
  const key = JSON.stringify(paths);
  const [resolved, setResolved] = useState<{ key: string; status: "trust" | "restricted" | "failed" }>();
  const status = explicitlyUntrusted !== undefined
    ? (explicitlyUntrusted ? "restricted" : "trust")
    : resolved?.key === key ? resolved.status : undefined;
  const untrusted = status === "restricted";
  const canConfirm = paths.length > 0 && (status === "trust" || untrusted);

  useEffect(() => {
    setResolved(undefined);
    if (explicitlyUntrusted !== undefined || !paths.length) return;
    const request = new AbortController();
    // A failed config lookup must never turn a restricted folder into a trust offer.
    void Promise.all(paths.map(path => readSourceState(path, request.signal))).then(states => {
      if (!request.signal.aborted) setResolved({ key, status: states.some(s => s.trustLevel === "untrusted") ? "restricted" : "trust" });
    }, () => {
      if (!request.signal.aborted) setResolved({ key, status: "failed" });
    });
    return () => request.abort();
  }, [explicitlyUntrusted, key]);

  // Codex 49173, 932800 YbrV. ICU chooses the locale's plural category for each message.
  const count = paths.length;
  const title = formatMessage({ id: untrusted ? "projectSetup.consent.untrustedTitle" : "projectSetup.consent.title" }, { count });
  const description = formatMessage({ id: untrusted ? "projectSetup.consent.untrustedDescription" : "projectSetup.consent.description" }, { count });
  const confirm = formatMessage({ id: untrusted ? "projectSetup.consent.openRestricted" : "projectSetup.consent.confirm" }, { count });
  const warning = status === "failed" ? formatMessage({ id: "onboarding.workspace.consentError" }) : reason;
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
        aria-label={title}
        tabIndex={-1}
        onSubmit={(event) => {
          event.preventDefault();
          if (canConfirm) onDecision(untrusted ? "restricted" : "trust");
        }}
      >
        <header className="mc-folder-trust-header">
          <h2>{title}</h2>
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
          <p className="mc-folder-trust-copy">{description}</p>
          {warning && <p role="alert" className="mc-folder-trust-reason">{warning}</p>}
        </div>

        <footer className="mc-folder-trust-footer">
          <button
            type="submit"
            className="mc-folder-trust-btn"
            data-primary="true"
            data-testid="folder-consent-confirm"
            disabled={!canConfirm}
          >
            <span>{confirm}</span>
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
        <button
          type="button"
          className="mc-folder-trust-close"
          aria-label={formatMessage({ id: "codex.dialog.closeButton", defaultMessage: "Close dialog" })}
          onClick={() => onDecision("cancel")}
        >
          {/* Desktop 49173, 226176.2d3c9fe3ee.js, feature dialog close glyph. */}
          <svg aria-hidden="true" focusable="false" width="20" height="20" viewBox="0 0 20 20">
            <path d="M13.70313 5.35938c0.25-0.25 0.67187-0.25 0.9375 0 0.25 0.26562 0.25 0.6875 0 0.9375l-3.70313 3.70312 3.70313 3.70313c0.25 0.25 0.25 0.67187 0 0.9375-0.26563 0.25-0.6875 0.25-0.9375 0l-3.70313-3.70313-3.70312 3.70313c-0.25 0.25-0.67188 0.25-0.9375 0-0.25-0.26563-0.25-0.6875 0-0.9375l3.70312-3.70313-3.70312-3.70312c-0.25-0.25-0.25-0.67188 0-0.9375 0.26562-0.25 0.6875-0.25 0.9375 0l3.70312 3.70312 3.70313-3.70312z" fill="currentColor" />
          </svg>
        </button>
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
