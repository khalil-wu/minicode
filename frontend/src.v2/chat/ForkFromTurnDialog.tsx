import { createElement, useId, useState } from "react";
import { GitBranch, Laptop } from "../lib/icons";
import { useI18n } from "../i18n";
import { useEscapeKey, useFocusTrap } from "../hooks/useFocusTrap";
import { useWorkbenchFocusGuard } from "../hooks/useWorkbenchFocusGuard";
import { mountDialog } from "../overlays/DialogService";

export type ForkTurnTarget = "same" | "worktree";

interface ForkFromTurnDialogProps {
  isWorktree: boolean;
  isGitRepo: boolean;
  currentBranch?: string;
  onResult: (choice: ForkTurnTarget | null) => void;
}

export function ForkFromTurnDialog({
  isWorktree,
  isGitRepo,
  currentBranch,
  onResult,
}: ForkFromTurnDialogProps) {
  const { locale } = useI18n();
  const isEn = locale === "en-US";
  const titleId = useId();
  const trapRef = useFocusTrap(true);
  useWorkbenchFocusGuard(true);
  const [selected, setSelected] = useState<ForkTurnTarget>(isGitRepo ? "worktree" : "same");
  useEscapeKey(() => onResult(null), true, trapRef);

  return (
    <div
      ref={trapRef}
      role="presentation"
      className="mc-dialog-backdrop mc-service-dialog-backdrop"
      onClick={() => onResult(null)}
    >
      <form
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
        className="mc-dialog-panel mc-service-dialog-panel"
        style={{ maxWidth: "460px" }}
        onClick={(event) => event.stopPropagation()}
        onSubmit={(event) => {
          event.preventDefault();
          onResult(selected);
        }}
      >
        <h2 id={titleId} className="mc-service-dialog-title">
          {isEn ? "Branch chat from here" : "从此处分支聊天"}
        </h2>
        <p style={{ margin: "0 0 12px", fontSize: "13px", color: "var(--text-secondary)" }}>
          {isEn
            ? "Choose where the new branch conversation starting from this turn should run."
            : "选择从当前历史轮次分叉出的新会话所运行的目录环境。"}
        </p>

        <div role="radiogroup" aria-label={isEn ? "Fork target" : "分支目标"} style={{ display: "flex", flexDirection: "column", gap: "8px", marginBottom: "16px" }}>
          <label
            style={{
              display: "flex",
              alignItems: "flex-start",
              gap: "10px",
              padding: "10px 12px",
              borderRadius: "10px",
              border: `1px solid ${selected === "same" ? "var(--accent-primary)" : "var(--border-subtle)"}`,
              background: selected === "same" ? "var(--surface-hover)" : "var(--surface-base)",
              cursor: "pointer",
            }}
          >
            <input
              type="radio"
              name="fork-target"
              value="same"
              checked={selected === "same"}
              onChange={() => setSelected("same")}
              style={{ marginTop: "3px" }}
            />
            <span style={{ display: "flex", flexDirection: "column", gap: "2px" }}>
              <span style={{ display: "inline-flex", alignItems: "center", gap: "6px", fontWeight: 500, fontSize: "13px" }}>
                <Laptop size={14} aria-hidden="true" />
                {isWorktree
                  ? (isEn ? "Use this worktree" : "在当前工作树中继续")
                  : (isEn ? "Use this workspace" : "在当前工作区中继续")}
              </span>
              <span style={{ fontSize: "12px", color: "var(--text-muted)" }}>
                {isEn
                  ? "Creates a new conversation truncated to this turn in the current checkout."
                  : "保留当前工作目录与文件状态，在截断至此轮次的上下文中继续对话。"}
              </span>
            </span>
          </label>

          {isGitRepo && (
            <label
              style={{
                display: "flex",
                alignItems: "flex-start",
                gap: "10px",
                padding: "10px 12px",
                borderRadius: "10px",
                border: `1px solid ${selected === "worktree" ? "var(--accent-primary)" : "var(--border-subtle)"}`,
                background: selected === "worktree" ? "var(--surface-hover)" : "var(--surface-base)",
                cursor: "pointer",
              }}
            >
              <input
                type="radio"
                name="fork-target"
                value="worktree"
                checked={selected === "worktree"}
                onChange={() => setSelected("worktree")}
                style={{ marginTop: "3px" }}
              />
              <span style={{ display: "flex", flexDirection: "column", gap: "2px" }}>
                <span style={{ display: "inline-flex", alignItems: "center", gap: "6px", fontWeight: 500, fontSize: "13px" }}>
                  <GitBranch size={14} aria-hidden="true" />
                  {isEn ? "Create a new worktree" : "创建新的隔离 Worktree"}
                </span>
                <span style={{ fontSize: "12px", color: "var(--text-muted)" }}>
                  {currentBranch
                    ? (isEn
                      ? `Forks at this turn and isolates changes into a fresh Git worktree from ${currentBranch}.`
                      : `从此轮次分叉并基于 ${currentBranch} 创建干净的隔离 Git 工作树，不污染当前目录。`)
                    : (isEn
                      ? "Forks at this turn and isolates changes into a fresh Git worktree."
                      : "从此轮次分叉并创建干净的隔离 Git 工作树，避免污染当前工作区。")}
                </span>
              </span>
            </label>
          )}
        </div>

        <div className="mc-service-dialog-actions">
          <button type="button" className="mc-dialog-btn" data-variant="ghost" onClick={() => onResult(null)}>
            {isEn ? "Cancel" : "取消"}
          </button>
          <button type="submit" className="mc-dialog-btn" data-variant="primary">
            {selected === "worktree"
              ? (isEn ? "Fork in new worktree" : "在新 Worktree 中分支")
              : (isEn ? "Branch chat" : "从此处分支")}
          </button>
        </div>
      </form>
    </div>
  );
}

export function promptForkFromTurn(options: {
  isWorktree: boolean;
  isGitRepo: boolean;
  currentBranch?: string;
}): Promise<ForkTurnTarget | null> {
  return mountDialog<ForkTurnTarget | null>((finish) => createElement(ForkFromTurnDialog, {
    ...options,
    onResult: finish,
  }));
}
