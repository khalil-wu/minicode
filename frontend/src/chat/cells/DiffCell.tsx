import { useContext, useEffect, useMemo, useRef, useState, type KeyboardEvent, type MouseEvent } from "react";
import { DiffFileChevron, DiffResourceIcon, DiffUndoIcon } from "../../lib/output-file-source-icons";
import { DiffHoverPreview } from "./DiffHoverPreview";
import type { DiffCellState, DiffFileChange } from "./cell-types";
import { diffCellTitle } from "./diff-cell-labels";
import { useAppStore } from "../../stores";
import { useI18n, type TranslationKey } from "../../i18n";
import { basename } from "../../lib/workspace-display";
import { workspaceRelativeDiffPath } from "../diff-paths";
import { initialDiffReviewPatch } from "../diff-review-state";
import { commandResultSucceeded, sendClientCommandAwaitResult } from "../../protocol/ws-outbox";
import { pushToast } from "../../overlays/ToastContainer";
import { showConfirm } from "../../overlays/DialogService";
import { normalizeWorkspaceRoot, workspaceRootsEqual } from "../../lib/workspace-path";
import "./cells.css";
import "./DiffCell.css";
import { TranscriptReadingContext, useTranscriptReadingPreference } from "../transcript-reading-state";
import { loadMessageTurnDiff } from "../load-message-turn-diff";
import { summarizeTurnDiff } from "../../lib/turn-diff";
import { openWorkspaceFilePreview } from "../open-attachment-preview";
import { isImeComposingEvent } from "../../hooks/useFocusTrap";

interface PatchConflictEntry {
  path: string;
  reason: string;
}

interface PatchOutcomeDialogState {
  action: "revert" | "reapply";
  status: string;
  message: string;
  applied: string[];
  applicable: string[];
  partialAvailable: boolean;
  skipped: string[];
  conflicts: PatchConflictEntry[];
}

const TURN_DIFF_REVERTED_STORAGE_KEY = "minicode:turn-diff-reverted:v1";
const MAX_PERSISTED_TURN_DIFF_STATES = 256;

function readPersistedTurnDiffMap(): Record<string, boolean> {
  try {
    if (typeof window === "undefined" || !window.localStorage) return {};
    const raw = window.localStorage.getItem(TURN_DIFF_REVERTED_STORAGE_KEY);
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    return parsed as Record<string, boolean>;
  } catch {
    return {};
  }
}

function readPersistedTurnDiffReverted(key: string): boolean {
  return readPersistedTurnDiffMap()[key] === true;
}

function writePersistedTurnDiffReverted(key: string, reverted: boolean): void {
  try {
    if (typeof window === "undefined" || !window.localStorage) return;
    const current = readPersistedTurnDiffMap();
    if (reverted) {
      delete current[key];
      current[key] = true;
      const keys = Object.keys(current);
      if (keys.length > MAX_PERSISTED_TURN_DIFF_STATES) {
        for (const staleKey of keys.slice(0, keys.length - MAX_PERSISTED_TURN_DIFF_STATES)) {
          delete current[staleKey];
        }
      }
    } else {
      delete current[key];
    }
    window.localStorage.setItem(TURN_DIFF_REVERTED_STORAGE_KEY, JSON.stringify(current));
  } catch {
    // Ignore storage quota or privacy-mode errors.
  }
}

function hashUnifiedDiff(text: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, "0");
}

function turnDiffStateKey(conversationId: string | null | undefined, workspaceRoot: string, patch: string): string {
  return `diff-reverted:${conversationId || ""}\0${normalizeWorkspaceRoot(workspaceRoot)}\0${hashUnifiedDiff(patch)}`;
}

export function DiffCell({ cell, showActions = true, allowRevert = true, conversationId, workspaceRoot }: { cell: DiffCellState; showActions?: boolean; allowRevert?: boolean; conversationId?: string; workspaceRoot?: string }) {
  const { t: tr, locale } = useI18n();
  const turnReading = useContext(TranscriptReadingContext);
  const [showAllFiles, setShowAllFiles, userChangedFiles] = useTranscriptReadingPreference(`diff-files:${cell.id}`, false);
  const [reverting, setReverting] = useState(false);
  const [loadingDiff, setLoadingDiff] = useState(false);
  const [diffError, setDiffError] = useState("");
  const [outcomeDialog, setOutcomeDialog] = useState<PatchOutcomeDialogState | null>(null);
  const outcomeDialogRef = useRef<HTMLDivElement | null>(null);
  const outcomeReturnFocusRef = useRef<HTMLElement | null>(null);
  const toggleActionBtnRef = useRef<HTMLButtonElement | null>(null);
  const closeOutcomeDialog = (restoreFocus = false) => {
    const active = document.activeElement;
    const hadFocus = Boolean(active && outcomeDialogRef.current?.contains(active));
    const restoreTarget = outcomeReturnFocusRef.current?.isConnected
      ? outcomeReturnFocusRef.current
      : toggleActionBtnRef.current;
    setOutcomeDialog(null);
    if ((restoreFocus || hadFocus) && restoreTarget?.isConnected) {
      queueMicrotask(() => restoreTarget.focus({ preventScroll: true }));
    }
  };
  useEffect(() => {
    if (!outcomeDialog) return;
    const active = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    if (active && active !== document.body && !outcomeDialogRef.current?.contains(active)) {
      outcomeReturnFocusRef.current = active;
    } else if (toggleActionBtnRef.current?.isConnected) {
      outcomeReturnFocusRef.current = toggleActionBtnRef.current;
    }
  }, [outcomeDialog]);
  const diffRequest = useRef<AbortController | null>(null);
  const activeWorkspace = useAppStore((state) => state.workingDirectory);
  const activeConversationId = useAppStore((state) => state.conversationId);
  const workingDirectory = workspaceRoot ?? activeWorkspace;
  const ownerConversationId = conversationId ?? activeConversationId;
  const visibleScope = useRef({ id: cell.id, conversationId: ownerConversationId, workspaceRoot: workingDirectory });
  visibleScope.current = { id: cell.id, conversationId: ownerConversationId, workspaceRoot: workingDirectory };
  const files = useMemo(() => cell.files.map((file) => ({
    ...file,
    path: workspaceRelativeDiffPath(file.path, workingDirectory) || file.path,
    oldPath: file.oldPath
      ? workspaceRelativeDiffPath(file.oldPath, workingDirectory) || file.oldPath
      : undefined,
  })), [cell.files, workingDirectory]);
  const unifiedPatch = useMemo(() => files.map((file) => file.patch ?? "").join("\n"), [files]);
  const revertStateKey = useMemo(
    () => turnDiffStateKey(ownerConversationId, workingDirectory, unifiedPatch),
    [ownerConversationId, workingDirectory, unifiedPatch],
  );
  const [reverted, setReverted] = useState(
    () => turnReading?.get(revertStateKey) === true || readPersistedTurnDiffReverted(revertStateKey),
  );
  useEffect(() => {
    setReverting(false);
    setReverted(turnReading?.get(revertStateKey) === true || readPersistedTurnDiffReverted(revertStateKey));
    setLoadingDiff(false);
    setDiffError("");
    setOutcomeDialog(null);
    return () => { diffRequest.current?.abort(); diffRequest.current = null; };
  }, [cell.id, ownerConversationId, activeConversationId, normalizeWorkspaceRoot(workingDirectory), revertStateKey, turnReading]);
  const singleFileRenamed = files.length === 1 && Boolean(files[0].oldPath && files[0].oldPath !== files[0].path);
  const singleFileDisplayPath = singleFileRenamed
    ? `${files[0].oldPath} → ${files[0].path}`
    : files[0]?.path ?? "";
  const title = cell.historical || cell.source === "workspace_snapshot"
    ? tr("{title} {count} 个文件", { title: tr(diffCellTitle(cell) as TranslationKey), count: cell.files.length })
    : files.length === 1
      ? tr("已编辑 {filename}", { filename: basename(files[0].path) })
      : tr("已编辑 {count} 个文件", { count: files.length.toLocaleString(locale) });
  const visibleFiles = showAllFiles ? files : files.slice(0, 3);
  const hiddenFileCount = Math.max(0, files.length - visibleFiles.length);
  const canRevert = !cell.deferredDiff && !cell.truncated && cell.source !== "workspace_snapshot"
    && files.length > 0 && files.every((file) => file.patch && !file.isTruncated);

  const showDiffReview = (reviewFiles: DiffFileChange[], path?: string, truncated = cell.truncated) => {
    const reviewableFiles = reviewFiles.filter((file) => Boolean(file.patch));
    if (reviewableFiles.length === 0) return;
    const selectedPath = path ?? reviewableFiles[0].path;
    useAppStore.setState({ gitReviewRequest: null });
    useAppStore.getState().setDiffReviewState({
      requestId: `diff-cell-${cell.id}`,
      conversationId: ownerConversationId ?? undefined,
      workspaceRoot: workingDirectory,
      turnId: cell.deferredDiff?.turnId,
      messageId: cell.deferredDiff?.messageId,
      toolName: cell.source === "workspace_snapshot" ? tr("工作区比较") : tr("助手修改"),
      truncated,
      diff: initialDiffReviewPatch(reviewableFiles.map((file) => ({
        path: file.path,
        patch: file.patch ?? "",
        additions: file.additions,
        deletions: file.deletions,
      })), selectedPath),
      files: reviewableFiles.map((file) => ({
        path: file.path,
        patch: file.patch ?? "",
        additions: file.additions,
        deletions: file.deletions,
      })),
      selectedPath,
      status: "viewing",
      mode: "view",
      fileDecisions: {},
      lineComments: [],
    });
    useAppStore.getState().setRightStackTab("diff");
  };

  const loadDiffFiles = async () => {
    if (!cell.deferredDiff) return;
    if (diffRequest.current) return;
    const request = new AbortController();
    diffRequest.current = request;
    setLoadingDiff(true);
    setDiffError("");
    try {
      const loaded = await loadMessageTurnDiff(cell.deferredDiff, request.signal);
      if (!loaded || request.signal.aborted) return;
      const summary = summarizeTurnDiff(loaded);
      if (!summary) throw new Error(tr("这一轮没有可用的历史差异"));
      return { files: summary.files.map((file) => ({ ...file,
        path: workspaceRelativeDiffPath(file.path, workingDirectory) || file.path,
        isTruncated: loaded.truncated,
      })), truncated: loaded.truncated };
    } catch (error) {
      if (request.signal.aborted) return;
      const message = error instanceof Error ? error.message : tr("无法加载历史差异");
      setDiffError(message);
      pushToast(message, "error");
    } finally {
      if (diffRequest.current === request) { diffRequest.current = null; setLoadingDiff(false); }
    }
  };

  const openDiffReview = async (path?: string) => {
    if (!cell.deferredDiff) { showDiffReview(files, path); return; }
    const loaded = await loadDiffFiles();
    if (loaded) showDiffReview(loaded.files, path, loaded.truncated);
  };

  const openDiffFile = (path: string, event: { ctrlKey?: boolean; metaKey?: boolean }) => {
    if (event.ctrlKey || event.metaKey) {
      openWorkspaceFilePreview({ path, workspaceRoot: workingDirectory, conversationId: ownerConversationId ?? null, isPreview: false });
      return;
    }
    void openDiffReview(path);
  };

  const toggleTurnPatch = async (
    mode: "revert" | "reapply",
    options?: { allowPartial?: boolean; skipInitialConfirm?: boolean },
  ) => {
    const isSameCell = () => {
      const scope = visibleScope.current;
      return scope.id === cell.id && scope.conversationId === ownerConversationId
        && workspaceRootsEqual(scope.workspaceRoot, workingDirectory);
    };
    const isCurrent = () => {
      const state = useAppStore.getState();
      return isSameCell() && state.conversationId === ownerConversationId
        && workspaceRootsEqual(state.workingDirectory, workingDirectory);
    };
    if (!canRevert || reverting || !isCurrent()) return;
    const isRevert = mode === "revert";
    const allowPartial = Boolean(options?.allowPartial);
    if (!allowPartial && isRevert && reverted) return;
    if (!allowPartial && !isRevert && !reverted) return;
    const patch = unifiedPatch;
    const targetStateKey = revertStateKey;
    const ownerTitle = useAppStore.getState().conversations.find((conversation) => conversation.id === ownerConversationId)?.title || tr("原任务");
    setReverting(true);
    try {
      if (!options?.skipInitialConfirm) {
        const confirmed = await showConfirm({
          title: isRevert ? tr("撤销更改") : tr("重新应用更改"),
          message: isRevert
            ? tr("撤销 {owner} 中显示的 {count} 个文件更改？\n工作区：{cwd}", { owner: ownerTitle, count: files.length, cwd: workingDirectory })
            : tr("重新应用 {owner} 中显示的 {count} 个文件更改？\n工作区：{cwd}", { owner: ownerTitle, count: files.length, cwd: workingDirectory }),
          confirmLabel: isRevert ? tr("撤销") : tr("重新应用"),
          cancelLabel: tr("取消"),
          danger: isRevert,
        });
        if (!confirmed) return;
      }
      if (!isCurrent()) {
        pushToast(
          isRevert
            ? tr("任务或工作区已切换，未撤销 {owner} 中的更改。返回原任务后重试。", { owner: ownerTitle })
            : tr("任务或工作区已切换，未重新应用 {owner} 中的更改。返回原任务后重试。", { owner: ownerTitle }),
          "info",
          5000,
        );
        return;
      }
      const commandType = isRevert ? "diff.git_revert_patch" : "diff.git_reapply_patch";
      const result = await sendClientCommandAwaitResult({
        type: commandType,
        conversation_id: ownerConversationId,
        workspace_root: workingDirectory,
        patch,
        confirmed: true,
        allow_partial: allowPartial,
      }, commandType);
      if (!commandResultSucceeded(result)) {
        const resultData = (result.data ?? {}) as {
          status?: string;
          applied?: string[];
          applicable?: string[];
          partial_available?: boolean;
          skipped?: string[];
          conflicts?: PatchConflictEntry[];
        };
        const applied = Array.isArray(resultData.applied) ? resultData.applied : [];
        const applicable = Array.isArray(resultData.applicable) ? resultData.applicable : [];
        const partialAvailable = Boolean(resultData.partial_available) && applicable.length > 0;
        const skipped = Array.isArray(resultData.skipped) ? resultData.skipped : [];
        const conflicts = Array.isArray(resultData.conflicts) ? resultData.conflicts : [];
        if (allowPartial && applied.length > 0) {
          turnReading?.set(targetStateKey, isRevert);
          writePersistedTurnDiffReverted(targetStateKey, isRevert);
          if (isSameCell()) setReverted(isRevert);
          if (isCurrent()) {
            useAppStore.getState().requestGitChanges();
            useAppStore.getState().invalidateGitOverview(workingDirectory);
          }
        }
        if (isSameCell() && (applied.length > 0 || applicable.length > 0 || skipped.length > 0 || conflicts.length > 0)) {
          setOutcomeDialog({
            action: mode,
            status: resultData.status || "conflict",
            message: result.message || (isRevert ? tr("撤销更改失败") : tr("重新应用更改失败")),
            applied,
            applicable,
            partialAvailable,
            skipped,
            conflicts,
          });
        }
        if (allowPartial && applied.length > 0) {
          pushToast(
            isRevert
              ? tr("已部分撤销 {applied} 个无冲突文件，另有 {conflicts} 个文件冲突。", { applied: applied.length, conflicts: conflicts.length })
              : tr("已部分重新应用 {applied} 个无冲突文件，另有 {conflicts} 个文件冲突。", { applied: applied.length, conflicts: conflicts.length }),
            "info",
            5000,
          );
          return;
        }
        throw new Error(result.message || (isRevert ? tr("撤销更改失败") : tr("重新应用更改失败")));
      }
      turnReading?.set(targetStateKey, isRevert);
      writePersistedTurnDiffReverted(targetStateKey, isRevert);
      if (isSameCell()) {
        setReverted(isRevert);
        setOutcomeDialog(null);
      }
      if (isCurrent()) {
        useAppStore.getState().requestGitChanges();
        useAppStore.getState().invalidateGitOverview(workingDirectory);
      }
      pushToast(isRevert ? tr("{owner} 中的更改已撤销。", { owner: ownerTitle }) : tr("{owner} 中的更改已重新应用。", { owner: ownerTitle }), "success", 3000);
    } catch (error) {
      pushToast(
        isRevert
          ? tr("{owner} 撤销失败：{message}", { owner: ownerTitle, message: error instanceof Error ? error.message : tr("撤销更改失败") })
          : tr("{owner} 重新应用失败：{message}", { owner: ownerTitle, message: error instanceof Error ? error.message : tr("重新应用更改失败") }),
        "error",
        5000,
      );
    } finally {
      if (isSameCell()) setReverting(false);
    }
  };

  const card = (
    <div className="diff-cell">
      <div className="diff-cell-header-row">
        {showActions && <button type="button" className="diff-cell-header-review-hit" aria-label={tr("查看这一轮的变更")}
          onClick={() => void openDiffReview()}
          disabled={loadingDiff || (!cell.deferredDiff && !files.some(file => Boolean(file.patch)))} />}
        <div className="diff-cell-header-button diff-cell-header-static">
          <span className="diff-cell-icon-tile" aria-hidden="true"><DiffResourceIcon size={24} /></span>
          <span className="diff-cell-heading">
            <span className="diff-cell-title" title={cell.historical ? tr("后续操作可能改变文件；这里展示编辑完成时的记录。") : singleFileRenamed ? singleFileDisplayPath : undefined}>{title}</span>
            {singleFileRenamed && (
              <span className="diff-cell-rename-origin" title={singleFileDisplayPath} style={{ fontSize: "var(--text-xs)", color: "var(--text-muted)" }}>
                {files[0].oldPath} → {files[0].path}
              </span>
            )}
            <span className="diff-cell-stats diff-cell-header-stats diff-cell-header-default-subtitle">
              <span className="diff-cell-added">+{cell.summary.added.toLocaleString(locale)}</span>
              <span className="diff-cell-removed">-{cell.summary.deleted.toLocaleString(locale)}</span>
            </span>
            {showActions && <span className="diff-cell-header-hover-subtitle">{tr("查看变更")}</span>}
          </span>
        </div>
        {showActions && !cell.historical && (
          <div className="diff-cell-header-actions">
            {allowRevert && activeConversationId === ownerConversationId && workspaceRootsEqual(activeWorkspace, workingDirectory) && <button
              ref={toggleActionBtnRef}
              type="button"
              className={reverted ? "diff-cell-action-button diff-cell-action-button-accent" : "diff-cell-action-button diff-cell-action-button-danger"}
              onClick={() => void toggleTurnPatch(reverted ? "reapply" : "revert")}
              disabled={!canRevert || reverting}
              data-reverted={reverted ? "true" : undefined}
              title={reverted ? tr("重新应用这些更改") : tr("撤销这些更改")}
            >
              <span>{reverting ? (reverted ? tr("正在重新应用") : tr("正在撤销")) : reverted ? tr("重新应用") : tr("撤销")}</span>
              <DiffUndoIcon size={16} aria-hidden="true" />
            </button>}
            <button
              type="button"
              className="diff-cell-action-button diff-cell-action-button-accent"
              onClick={() => void openDiffReview()}
              disabled={loadingDiff || (!cell.deferredDiff && !files.some((file) => Boolean(file.patch)))}
              title={tr("在审核面板查看更改")}
            >
              <span>{loadingDiff ? tr("正在加载差异…") : tr("查看变更")}</span>
            </button>
          </div>
        )}
      </div>
      {cell.truncated && <span className="diff-cell-history-note">{tr("不完整历史Diff：保存的差异已截断，无法撤销。")}</span>}
      {diffError && <span className="diff-cell-history-error" role="alert">{diffError}</span>}
      {outcomeDialog && (
        <div
          ref={outcomeDialogRef}
          tabIndex={-1}
          role="dialog"
          aria-modal="false"
          aria-label={outcomeDialog.action === "revert" ? tr("撤销结果详情") : tr("重新应用结果详情")}
          className="diff-cell-outcome-dialog"
          onKeyDown={(event) => {
            if (isImeComposingEvent(event)) {
              if (event.key === "Escape") event.stopPropagation();
              return;
            }
            if (event.key === "Escape" && !event.defaultPrevented) {
              event.preventDefault();
              event.stopPropagation();
              closeOutcomeDialog(true);
            }
          }}
          style={{
            marginTop: 8,
            padding: "10px 12px",
            borderRadius: 8,
            border: "1px solid var(--border-subtle)",
            background: "var(--surface-elevated)",
            fontSize: "var(--text-xs)",
            display: "flex",
            flexDirection: "column",
            gap: 6,
          }}
        >
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
            <strong>{outcomeDialog.action === "revert" ? tr("部分文件存在撤销冲突") : tr("部分文件存在重新应用冲突")}</strong>
            <button type="button" onClick={() => closeOutcomeDialog(true)} aria-label={tr("关闭")} style={{ background: "none", border: "none", cursor: "pointer", color: "var(--text-muted)" }}>×</button>
          </div>
          {outcomeDialog.applied.length > 0 && (
            <div>
              <div style={{ fontWeight: 600, color: "var(--state-success)" }}>{tr("已干净应用 ({count})", { count: outcomeDialog.applied.length })}</div>
              {outcomeDialog.applied.map((filePath) => (
                <button key={`applied:${filePath}`} type="button" onClick={() => openWorkspaceFilePreview({ path: filePath, workspaceRoot: workingDirectory, conversationId: ownerConversationId ?? null, isPreview: false })} style={{ display: "block", background: "none", border: "none", padding: "2px 0", color: "var(--accent-primary)", cursor: "pointer", textAlign: "left" }}>{filePath}</button>
              ))}
            </div>
          )}
          {outcomeDialog.applicable.length > 0 && (
            <div>
              <div style={{ fontWeight: 600, color: "var(--text-secondary)" }}>{tr("可干净处理 ({count}，尚未改盘)", { count: outcomeDialog.applicable.length })}</div>
              {outcomeDialog.applicable.map((filePath) => (
                <button key={`applicable:${filePath}`} type="button" onClick={() => openWorkspaceFilePreview({ path: filePath, workspaceRoot: workingDirectory, conversationId: ownerConversationId ?? null, isPreview: false })} style={{ display: "block", background: "none", border: "none", padding: "2px 0", color: "var(--accent-primary)", cursor: "pointer", textAlign: "left" }}>{filePath}</button>
              ))}
            </div>
          )}
          {outcomeDialog.skipped.length > 0 && (
            <div>
              <div style={{ fontWeight: 600, color: "var(--text-muted)" }}>{tr("已跳过 ({count})", { count: outcomeDialog.skipped.length })}</div>
              {outcomeDialog.skipped.map((filePath) => (
                <div key={`skipped:${filePath}`}>{filePath}</div>
              ))}
            </div>
          )}
          {outcomeDialog.conflicts.length > 0 && (
            <div>
              <div style={{ fontWeight: 600, color: "var(--state-danger)" }}>{tr("冲突 ({count})", { count: outcomeDialog.conflicts.length })}</div>
              {outcomeDialog.conflicts.map((entry, idx) => (
                <div key={`conflict:${entry.path || idx}`} style={{ marginTop: 2 }}>
                  {entry.path ? (
                    <button type="button" onClick={() => openWorkspaceFilePreview({ path: entry.path, workspaceRoot: workingDirectory, conversationId: ownerConversationId ?? null, isPreview: false })} style={{ background: "none", border: "none", padding: 0, color: "var(--accent-primary)", cursor: "pointer", textDecoration: "underline" }}>{entry.path}</button>
                  ) : null}
                  {entry.reason ? <div style={{ color: "var(--text-muted)", whiteSpace: "pre-wrap" }}>{entry.reason}</div> : null}
                </div>
              ))}
            </div>
          )}
          {outcomeDialog.partialAvailable && outcomeDialog.applicable.length > 0 && (
            <div style={{ display: "flex", justifyContent: "flex-end", gap: 8, marginTop: 4 }}>
              <button
                type="button"
                className="diff-cell-action-button diff-cell-action-button-accent"
                disabled={reverting}
                onClick={() => void toggleTurnPatch(outcomeDialog.action, { allowPartial: true, skipInitialConfirm: true })}
              >
                {outcomeDialog.action === "revert"
                  ? tr("仅撤销无冲突文件 ({count})", { count: outcomeDialog.applicable.length })
                  : tr("仅重新应用无冲突文件 ({count})", { count: outcomeDialog.applicable.length })}
              </button>
            </div>
          )}
        </div>
      )}
      {files.length > 1 && <div className="diff-cell-files">
        {visibleFiles.map((file, index) => <DiffFileSection key={`${ownerConversationId}:${cell.id}:${file.path || index}`} file={file} disabled={loadingDiff}
          readingKey={`diff-file:${cell.id}:${file.path || index}`}
          onOpen={showActions && (file.patch || cell.deferredDiff) ? event => openDiffFile(file.path, event) : undefined} />)}
      </div>}
      {files.length > 3 && (
        <button
          type="button"
          className="diff-cell-more-files"
          aria-expanded={showAllFiles}
          onClick={() => { userChangedFiles.current = true; setShowAllFiles((value) => !value); }}
        >
          <span>{showAllFiles ? tr("收起文件列表") : tr("再显示 {count} 个文件", { count: hiddenFileCount })}</span>
          <DiffFileChevron size={16} className="diff-cell-more-chevron" data-expanded={showAllFiles} aria-hidden="true" />
        </button>
      )}
    </div>
  );

  return files.length === 1
    ? <DiffHoverPreview file={files[0]} displayPath={singleFileDisplayPath} disabled={loadingDiff}
        onOpen={showActions ? event => openDiffFile(files[0].path, event) : undefined}
        readingKey={`diff-file:${cell.id}:${files[0].path}`}>
        {card}
      </DiffHoverPreview>
    : card;
}

function DiffFileSection({ file, onOpen, disabled, readingKey }: {
  file: DiffFileChange; onOpen?: (event: MouseEvent<HTMLElement> | KeyboardEvent<HTMLElement>) => void; disabled?: boolean; readingKey: string;
}) {
  const { locale } = useI18n();
  const renamed = Boolean(file.oldPath && file.oldPath !== file.path);
  const fullLabel = renamed ? `${file.oldPath} → ${file.path}` : file.path;
  const contents = <>
    <span className="diff-cell-file-path" title={fullLabel}>
      {renamed ? (
        <>
          <DiffFilePath path={file.oldPath!} />
          <span className="diff-cell-rename-arrow" aria-hidden="true"> → </span>
          <DiffFilePath path={file.path} />
        </>
      ) : (
        <DiffFilePath path={file.path} />
      )}
    </span>
    <span className="diff-cell-stats"><span className="diff-cell-added">+{file.additions.toLocaleString(locale)}</span><span className="diff-cell-removed">-{file.deletions.toLocaleString(locale)}</span></span>
  </>;
  return <section className="diff-file-section">
    <DiffHoverPreview file={file} displayPath={fullLabel} disabled={disabled} onOpen={onOpen} readingKey={readingKey}>
      {onOpen
        ? <button type="button" className="diff-file-section-header" aria-label={fullLabel} onClick={onOpen} disabled={disabled}>{contents}</button>
        : <div className="diff-file-section-header">{contents}</div>}
    </DiffHoverPreview>
  </section>;
}

function DiffFilePath({ path }: { path: string }) {
  const normalized = path.replace(/\\/g, "/");
  const separator = normalized.lastIndexOf("/");
  if (separator < 0) return <span className="diff-cell-file-name">{path}</span>;
  const directory = separator >= 0 ? normalized.slice(0, separator + 1) : "";
  const filename = separator >= 0 ? normalized.slice(separator + 1) : normalized;
  return <><span className="diff-cell-sr-only">{path}</span><span className="diff-cell-file-path-visual" aria-hidden="true">
    {directory && <span className="diff-cell-file-dir">{directory}</span>}<span className="diff-cell-file-name">{filename}</span>
  </span></>;
}
