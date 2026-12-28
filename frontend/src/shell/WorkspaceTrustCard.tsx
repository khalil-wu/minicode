import { useState } from "react";
import { ShieldAlert } from "../lib/icons";
import { useI18n } from "../i18n";
import { isDesktop, trustWorkspace } from "../desktop/runtime";
import { activateWorkspaceFolder } from "../workspace/open-workspace-folder";
import { useAppStore } from "../stores";
import { pushToast } from "../overlays/ToastContainer";

const UNTRUSTED_WORKSPACE_PATTERN =
  /outside the trusted workspace|workspace(?: folder)? is not trusted|workspace_untrusted|\bis not trusted\b|尚未受信任|未受信任/i;

export function isUntrustedWorkspaceError(message: string | null | undefined): boolean {
  if (!message) return false;
  return UNTRUSTED_WORKSPACE_PATTERN.test(message);
}

export function WorkspaceTrustCard({
  workspacePath,
  onTrusted,
  compact = false,
}: {
  workspacePath: string;
  onTrusted: () => void;
  compact?: boolean;
}) {
  const { locale } = useI18n();
  const isEn = locale === "en-US";
  const [trusting, setTrusting] = useState(false);

  const handleTrust = async () => {
    if (!workspacePath || trusting) return;
    setTrusting(true);
    try {
      if (isDesktop()) {
        const trusted = await trustWorkspace(workspacePath);
        if (!trusted) {
          pushToast(
            isEn ? `Workspace trust was cancelled for ${workspacePath}` : `未能信任工作区：${workspacePath}`,
            "warning",
          );
          return;
        }
      } else {
        const mode = useAppStore.getState().appMode === "code" ? "code" : "cowork";
        const activated = await activateWorkspaceFolder(workspacePath, mode);
        if (!activated) return;
      }
      onTrusted();
    } catch (error) {
      pushToast(error instanceof Error ? error.message : String(error), "error");
    } finally {
      setTrusting(false);
    }
  };

  return (
    <div
      role="region"
      aria-label={isEn ? "Workspace trust required" : "此工作区尚未受信任"}
      data-testid="workspace-trust-card"
      style={{
        margin: compact ? "8px" : "12px",
        padding: compact ? "12px" : "14px",
        borderRadius: "var(--radius-md, 8px)",
        border: "1px solid var(--mc-code-border-strong, var(--border-subtle))",
        background: "var(--mc-code-widget-bg, var(--surface-soft))",
        color: "var(--text-primary)",
        display: "flex",
        flexDirection: "column",
        gap: "8px",
        fontSize: "var(--text-xs, 12px)",
        lineHeight: 1.45,
      }}
    >
      <div style={{ display: "flex", alignItems: "center", gap: "6px", fontWeight: 600, color: "var(--text-primary)" }}>
        <ShieldAlert size={15} style={{ color: "var(--state-warning)", flexShrink: 0 }} aria-hidden="true" />
        <span>{isEn ? "This workspace is not trusted" : "此工作区尚未受信任"}</span>
      </div>
      <div style={{ color: "var(--text-secondary)" }}>
        {isEn
          ? "Trust this folder to browse files, search workspace content, inspect Git changes, and run tests."
          : "信任此文件夹后即可浏览文件、搜索内容、查看 Git 变更并运行测试。"}
      </div>
      {workspacePath && (
        <div
          title={workspacePath}
          style={{
            color: "var(--text-muted)",
            fontFamily: "var(--font-mono)",
            fontSize: "11px",
            wordBreak: "break-all",
            padding: "4px 6px",
            borderRadius: "4px",
            background: "var(--mc-code-editor-bg, var(--surface-base))",
            border: "1px solid var(--mc-code-border, var(--border-subtle))",
          }}
        >
          {workspacePath}
        </div>
      )}
      <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap", paddingTop: "2px" }}>
        <button
          type="button"
          disabled={!workspacePath || trusting}
          onClick={() => void handleTrust()}
          style={{
            height: "26px",
            padding: "0 10px",
            borderRadius: "4px",
            border: "1px solid transparent",
            background: "var(--accent-primary)",
            color: "var(--text-on-accent, #ffffff)",
            fontSize: "12px",
            fontWeight: 500,
            whiteSpace: "nowrap",
            flexShrink: 0,
            cursor: !workspacePath || trusting ? "default" : "pointer",
            opacity: !workspacePath || trusting ? 0.6 : 1,
          }}
        >
          {trusting
            ? (isEn ? "Trusting…" : "正在信任…")
            : (isEn ? "Trust This Folder" : "信任此文件夹")}
        </button>
      </div>
    </div>
  );
}
