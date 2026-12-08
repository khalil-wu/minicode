import { useEffect, useRef, useState } from "react";
import { CircleAlert, CircleX, GitBranch, GitCompare, LockKeyhole, RefreshCw, Sparkles } from "../lib/icons";
import { formatBytes } from "../lib/format-bytes";
import { useI18n } from "../i18n";
import { useAppStore } from "../stores";
import { refreshWorkspaceGitSnapshot } from "../lib/refreshWorkspaceGitSnapshot";
import { pushToast } from "../overlays/ToastContainer";
import { setGlobalStatusBarMounted, useWorkbenchStatusStore } from "./workbenchStatusStore";

export function WorkbenchStatusBar() {
  const { t: tr, locale } = useI18n();
  const isEn = locale === "en-US";
  const workingDirectory = useAppStore((s) => s.workingDirectory);
  const workspaceGit = useAppStore((s) => s.workspaceGit);
  const conversationBranch = useAppStore((s) => s.conversations.find((item) => item.id === s.conversationId)?.gitBranch ?? "");
  const openBottomTab = useAppStore((s) => s.openBottomTab);
  const snapshot = useWorkbenchStatusStore((s) => s.editorSnapshot);
  const [syncingGit, setSyncingGit] = useState(false);
  const checkout = useRef<AbortController | null>(null);
  const [checkingOut, setCheckingOut] = useState(false);
  const [detachedHead, setDetachedHead] = useState<{ label: string; icon: string }>();

  useEffect(() => {
    setGlobalStatusBarMounted(true);
    return () => setGlobalStatusBarMounted(false);
  }, []);
  useEffect(() => () => checkout.current?.abort(), [workingDirectory]);
  useEffect(() => {
    setDetachedHead(undefined);
    if (!workingDirectory || !workspaceGit?.isGitRepo || workspaceGit.branch) return;
    const request = new AbortController();
    void import("../panels/nativeCodeGitCheckout").then(({ nativeCodeDetachedHead }) =>
      nativeCodeDetachedHead(workingDirectory, request.signal)).then(head => {
        if (!request.signal.aborted) setDetachedHead(head);
      }).catch(() => {});
    return () => request.abort();
  }, [workingDirectory, workspaceGit]);

  const branch = workspaceGit ? workspaceGit.branch || detachedHead?.label || "" : conversationBranch;
  const errorCount = snapshot?.errorCount ?? 0;
  const warningCount = snapshot?.warningCount ?? 0;

  const handleCheckout = async () => {
    if (!workingDirectory || checkout.current) return;
    const controller = checkout.current = new AbortController();
    setCheckingOut(true);
    try {
      const { nativeCodeGitCheckout } = await import("../panels/nativeCodeGitCheckout");
      await nativeCodeGitCheckout(workingDirectory, locale, controller.signal);
    } catch (reason) {
      if (!controller.signal.aborted) pushToast(reason instanceof Error ? reason.message : String(reason), "error");
    } finally {
      if (checkout.current === controller) { checkout.current = null; setCheckingOut(false); }
    }
  };

  const handleSyncGit = async () => {
    if (!workingDirectory || syncingGit) return;
    setSyncingGit(true);
    try {
      await refreshWorkspaceGitSnapshot(workingDirectory);
    } catch (reason) {
      pushToast(reason instanceof Error ? reason.message : (isEn ? "Git sync failed" : "Git 状态刷新失败"), "error");
    } finally {
      setSyncingGit(false);
    }
  };

  return (
    <footer
      className="mc-workbench-statusbar"
      data-testid="workbench-global-statusbar"
      aria-label={isEn ? "Workbench status bar" : "工作台状态栏"}
    >
      <div className="mc-workbench-statusbar-left">
        {workingDirectory && branch && (
          <button
            type="button"
            className="mc-workbench-statusbar-item"
            title={isEn ? `Current Git branch: ${branch}` : `当前 Git 分支：${branch}`}
            aria-label={isEn ? `Current Git branch: ${branch}` : `当前 Git 分支：${branch}`}
            disabled={checkingOut || syncingGit}
            onClick={() => void handleCheckout()}
          >
            {detachedHead && !workspaceGit?.branch
              ? <span className={`codicon codicon-${detachedHead.icon}`} aria-hidden="true" />
              : <GitBranch size={12} aria-hidden="true" />}
            <span>{branch}</span>
          </button>
        )}
        {workingDirectory && (
          <button
            type="button"
            className="mc-workbench-statusbar-item"
            disabled={syncingGit}
            title={isEn ? "Refresh Git status" : "刷新 Git 状态"}
            aria-label={isEn ? "Refresh Git status" : "刷新 Git 状态"}
            onClick={() => void handleSyncGit()}
          >
            <RefreshCw size={12} className={syncingGit ? "animate-spin" : undefined} aria-hidden="true" />
          </button>
        )}
        {workingDirectory && (
          <button
            type="button"
            className="mc-workbench-statusbar-item"
            data-has-errors={errorCount > 0 || undefined}
            data-has-warnings={warningCount > 0 || undefined}
            title={tr("工作区：{v0} 错误 · {v1} 警告 · 点击打开问题面板", { v0: errorCount, v1: warningCount })}
            aria-label={tr("工作区：{v0} 错误 · {v1} 警告 · 点击打开问题面板", { v0: errorCount, v1: warningCount })}
            onClick={() => openBottomTab("problems")}
          >
            <CircleX size={12} aria-hidden="true" />
            <span>{errorCount}</span>
            <CircleAlert size={12} aria-hidden="true" />
            <span>{warningCount}</span>
          </button>
        )}
        {snapshot?.onOpenDiff && (
          <button
            type="button"
            className="mc-workbench-statusbar-item"
            data-status-priority="2"
            title={isEn ? "Compare active file with Git HEAD" : "查看当前文件 Git 差异"}
            onClick={snapshot.onOpenDiff}
          >
            <GitCompare size={12} aria-hidden="true" />
            <span style={{ color: "var(--diff-added-foreground)" }}>+{snapshot.diffAdditions ?? 0}</span>
            <span style={{ color: "var(--diff-removed-foreground)" }}>-{snapshot.diffDeletions ?? 0}</span>
          </button>
        )}
        {snapshot?.readOnly && (
          <span className="mc-workbench-statusbar-text" data-status-priority="2" title={tr("MiniCode 生成的只读工具结果")}>
            <LockKeyhole size={12} aria-hidden="true" /> {tr("只读")}
          </span>
        )}
        {snapshot?.saveStatus === "saved" && (
          <span className="mc-workbench-statusbar-text" style={{ color: "var(--state-success)" }}>{tr("已保存")}</span>
        )}
        {snapshot?.saveStatus === "error" && (
          <span className="mc-workbench-statusbar-text" style={{ color: "var(--state-danger)" }}>{tr("保存失败")}</span>
        )}
      </div>

      <div className="mc-workbench-statusbar-right">
        {snapshot?.sizeBytes != null && (
          <span className="mc-workbench-statusbar-text" data-status-priority="5">{formatBytes(snapshot.sizeBytes)}</span>
        )}
        {snapshot?.cursorText && (
          snapshot.canGoToLine && snapshot.onGoToLine ? (
            <button
              type="button"
              className="mc-workbench-statusbar-item"
              data-status-priority="0"
              title={tr("跳转到行/列")}
              aria-label={`${snapshot.cursorText} · ${tr("跳转到行/列")}`}
              onClick={snapshot.onGoToLine}
            >
              {snapshot.cursorText}
            </button>
          ) : (
            <span className="mc-workbench-statusbar-text" data-status-priority="0">{snapshot.cursorText}</span>
          )
        )}
        {snapshot?.indentLabel && (
          <span className="mc-workbench-statusbar-text" data-status-priority="2">{snapshot.indentLabel}</span>
        )}
        {snapshot?.encoding && (
          <button type="button" className="mc-workbench-statusbar-item" data-testid="workbench-statusbar-encoding"
            data-status-priority="3" aria-haspopup="dialog" disabled={!snapshot.onChangeEncoding}
            title={isEn ? "Select Encoding" : "选择文件编码"} onClick={() => snapshot.onChangeEncoding?.()}>
            {snapshot.encoding}
          </button>
        )}
        {snapshot?.eol && (
          snapshot.onToggleEol && !snapshot.readOnly ? (
            <button
              type="button"
              className="mc-workbench-statusbar-item"
              data-status-priority="3"
              title={isEn ? "Select End of Line Sequence" : "选择行尾序列"}
              aria-haspopup="listbox"
              onClick={snapshot.onToggleEol}
            >
              {snapshot.eol}
            </button>
          ) : (
            <span className="mc-workbench-statusbar-text" data-status-priority="3">{snapshot.eol}</span>
          )
        )}
        {snapshot?.languageLabel && (
          <span className="mc-workbench-statusbar-text" data-status-priority="1">{snapshot.languageLabel}</span>
        )}
        {snapshot?.predictionLabel && snapshot.onTriggerPrediction && (
          <button
            type="button"
            className="mc-workbench-statusbar-item"
            data-status-priority="2"
            disabled={snapshot.predictionPending}
            data-error={snapshot.predictionError || undefined}
            onClick={snapshot.onTriggerPrediction}
          >
            <Sparkles size={12} aria-hidden="true" />
            <span>{snapshot.predictionLabel}</span>
          </button>
        )}
      </div>
    </footer>
  );
}
