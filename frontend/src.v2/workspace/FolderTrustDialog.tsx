import { createRoot } from "react-dom/client";
import { ShieldAlert, ShieldCheck, X } from "../lib/icons";
import { useFocusTrap } from "../hooks/useFocusTrap";
import { useWorkbenchFocusGuard } from "../hooks/useWorkbenchFocusGuard";
import { AppLanguageBridge, useI18n } from "../i18n";
import "./FolderTrustDialog.css";

export type FolderTrustDecision = "trust" | "restricted" | "cancel";

export interface FolderTrustDialogOptions {
  folderPath: string;
  reason?: string;
}

export function FolderTrustDialog({
  folderPath,
  reason,
  onDecision,
}: FolderTrustDialogOptions & { onDecision: (decision: FolderTrustDecision) => void }) {
  const { locale } = useI18n();
  const focusRef = useFocusTrap(true);
  useWorkbenchFocusGuard(true);
  const isEn = locale === "en-US";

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
      <div
        className="mc-folder-trust-dialog"
        role="dialog"
        aria-modal="true"
        aria-label={isEn ? "Trust this folder?" : "是否信任此文件夹？"}
        tabIndex={-1}
      >
        <header className="mc-folder-trust-header">
          <div className="mc-folder-trust-title-row">
            <ShieldAlert size={18} aria-hidden="true" />
            <h2>{isEn ? "Do you trust the authors of this folder?" : "是否信任此文件夹？"}</h2>
          </div>
          <button
            type="button"
            className="mc-folder-trust-close"
            aria-label={isEn ? "Close" : "关闭"}
            onClick={() => onDecision("cancel")}
          >
            <X size={15} aria-hidden="true" />
          </button>
        </header>

        <div className="mc-folder-trust-body">
          <p className="mc-folder-trust-path" title={folderPath}>
            <code>{folderPath}</code>
          </p>
          <p className="mc-folder-trust-copy">
            {isEn
              ? "Trusting this folder allows MiniCode to load project rules (AGENTS.md, config.toml), project hooks, MCP definitions, and run tools in this workspace."
              : "信任此文件夹后，MiniCode 将允许加载其中的项目规则（AGENTS.md、config.toml）、项目钩子、MCP 配置并执行工作区工具。"}
          </p>
          <p className="mc-folder-trust-restricted-note">
            {isEn
              ? "If you are unsure, open in restricted mode (read-only plan mode, without authorizing this folder)."
              : "若不确定来源是否安全，可选择「以受限模式打开」（保持未授权状态并切换至只读受限模式，不自动加载项目脚本与钩子）。"}
          </p>
          {reason && <p role="alert" className="mc-folder-trust-reason">{reason}</p>}
        </div>

        <footer className="mc-folder-trust-footer">
          <button
            type="button"
            className="mc-folder-trust-btn"
            onClick={() => onDecision("cancel")}
          >
            {isEn ? "Cancel" : "取消"}
          </button>
          <button
            type="button"
            className="mc-folder-trust-btn"
            onClick={() => onDecision("restricted")}
          >
            {isEn ? "Open in restricted mode" : "以受限模式打开"}
          </button>
          <button
            type="button"
            className="mc-folder-trust-btn"
            data-primary="true"
            onClick={() => onDecision("trust")}
          >
            <ShieldCheck size={14} aria-hidden="true" />
            <span>{isEn ? "Trust this folder" : "信任此文件夹"}</span>
          </button>
        </footer>
      </div>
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
