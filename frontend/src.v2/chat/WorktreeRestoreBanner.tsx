import { useCallback, useEffect, useRef, useState } from "react";
import { AlertTriangle, LoaderCircle, RotateCcw } from "../lib/icons";
import { useAppStore } from "../stores";
import { useI18n } from "../i18n";
import {
  fetchWorkspaceGitWorktree,
  fetchWorkspaceGitWorktreeSnapshots,
  restoreWorkspaceGitWorktree,
  type WorktreeSnapshotEntry,
} from "../protocol/workspace";
import { canonicalWorkspacePath } from "../lib/workspace-display";
import { workspaceRootsEqual } from "../lib/workspace-path";
import { pushToast } from "../overlays/ToastContainer";

type BannerState =
  | { kind: "hidden" }
  | { kind: "restorable"; snapshot: WorktreeSnapshotEntry; repoRoot: string; missingPath: string }
  | { kind: "gone"; missingPath: string }
  | { kind: "error"; message: string };

export function WorktreeRestoreBanner() {
  const { t: tr, locale } = useI18n();
  const pick = useCallback((zh: string, en: string) => (locale === "en-US" ? en : zh), [locale]);
  const conversationId = useAppStore((state) => state.conversationId);
  const isConnected = useAppStore((state) => state.isConnected);
  const conversation = useAppStore((state) =>
    state.conversations.find((item) => item.id === state.conversationId),
  );
  const [banner, setBanner] = useState<BannerState>({ kind: "hidden" });
  const [restoring, setRestoring] = useState(false);
  const [retryToken, setRetryToken] = useState(0);
  const activeCheckId = useRef(0);

  const worktreePath = conversation?.worktreePath?.trim() || "";
  const repoRoot = worktreePath ? canonicalWorkspacePath(worktreePath) : "";
  const isIsolatedWorktree = Boolean(worktreePath && repoRoot && !workspaceRootsEqual(worktreePath, repoRoot));

  const checkWorktreeStatus = useCallback(async () => {
    if (!isConnected || !conversationId || !isIsolatedWorktree) {
      setBanner({ kind: "hidden" });
      return;
    }
    const seq = ++activeCheckId.current;
    try {
      const info = await fetchWorkspaceGitWorktree(repoRoot);
      if (seq !== activeCheckId.current) return;
      const present = Boolean(
        info.worktrees?.some((entry) => workspaceRootsEqual(entry.path, worktreePath)),
      );
      if (present) {
        setBanner({ kind: "hidden" });
        return;
      }
      const snapshotsResult = await fetchWorkspaceGitWorktreeSnapshots(repoRoot, conversationId);
      if (seq !== activeCheckId.current) return;
      const matched = snapshotsResult.snapshots.find((snap) =>
        (snap.conversation_id && snap.conversation_id === conversationId)
        || (snap.original_path && workspaceRootsEqual(snap.original_path, worktreePath)),
      ) ?? snapshotsResult.snapshots[0];
      if (matched) {
        setBanner({ kind: "restorable", snapshot: matched, repoRoot, missingPath: worktreePath });
      } else {
        setBanner({ kind: "gone", missingPath: worktreePath });
      }
    } catch (error) {
      if (seq !== activeCheckId.current) return;
      setBanner({
        kind: "error",
        message: error instanceof Error ? error.message : pick("无法检查工作树状态", "Couldn't check worktree status"),
      });
    }
  }, [isConnected, conversationId, isIsolatedWorktree, repoRoot, worktreePath, pick]);

  useEffect(() => {
    void checkWorktreeStatus();
    return () => {
      activeCheckId.current += 1;
    };
  }, [checkWorktreeStatus, retryToken]);

  const handleRestore = async () => {
    if (banner.kind !== "restorable" || restoring) return;
    setRestoring(true);
    try {
      const restored = await restoreWorkspaceGitWorktree(
        banner.repoRoot,
        banner.snapshot.id,
        banner.missingPath,
      );
      if (!restored.restored) {
        throw new Error(restored.error || pick("恢复工作树失败", "Failed to restore worktree"));
      }
      const store = useAppStore.getState();
      if (restored.path) store.setWorkingDirectory(restored.path);
      store.requestGitChanges();
      store.invalidateGitOverview(restored.path || banner.repoRoot);
      setBanner({ kind: "hidden" });
      pushToast(pick("工作树已恢复", "Worktree restored"), "success", 3000);
    } catch (error) {
      pushToast(error instanceof Error ? error.message : pick("恢复工作树失败", "Failed to restore worktree"), "error", 5000);
    } finally {
      setRestoring(false);
    }
  };

  if (banner.kind === "hidden") return null;

  return (
    <div
      role="status"
      aria-live="polite"
      data-worktree-restore-banner={banner.kind}
      className="worktree-restore-banner"
      style={{
        display: "flex",
        alignItems: "center",
        justifyContent: "space-between",
        gap: 12,
        padding: "10px 14px",
        margin: "8px 16px 0",
        borderRadius: 10,
        border: "1px solid var(--border-subtle)",
        background: "var(--surface-elevated)",
        fontSize: "var(--text-sm)",
      }}
    >
      <div style={{ display: "flex", alignItems: "center", gap: 10, minWidth: 0 }}>
        <AlertTriangle size={16} aria-hidden="true" style={{ flexShrink: 0, color: "var(--state-warning)" }} />
        <div style={{ minWidth: 0 }}>
          <div style={{ fontWeight: 600 }}>
            {banner.kind === "restorable"
              ? pick("工作树已清理", "Worktree cleaned up")
              : banner.kind === "gone"
                ? pick("当前工作目录缺失", "Current working directory missing")
                : pick("无法检查工作树状态", "Couldn't check worktree status")}
          </div>
          <div style={{ fontSize: "var(--text-xs)", color: "var(--text-muted)" }}>
            {banner.kind === "restorable"
              ? pick("已移除此聊天的工作树以节省磁盘空间", "This chat's worktree was removed to save disk space")
              : banner.kind === "gone"
                ? pick("此聊天的工作目录已不存在", "This chat's working directory no longer exists")
                : pick("重试以验证此聊天的工作目录", "Retry to verify this chat's working directory")}
          </div>
        </div>
      </div>
      {banner.kind === "restorable" && (
        <button
          type="button"
          className="mc-btn mc-btn-primary mc-btn-sm"
          disabled={restoring}
          onClick={() => void handleRestore()}
        >
          {restoring ? <LoaderCircle size={14} className="animate-spin" aria-hidden="true" /> : <RotateCcw size={14} aria-hidden="true" />}
          <span>{restoring ? pick("正在恢复…", "Restoring…") : pick("恢复工作树", "Restore worktree")}</span>
        </button>
      )}
      {banner.kind === "error" && (
        <button
          type="button"
          className="mc-btn mc-btn-secondary mc-btn-sm"
          onClick={() => setRetryToken((value) => value + 1)}
        >
          <RotateCcw size={14} aria-hidden="true" />
          <span>{tr("重试")}</span>
        </button>
      )}
    </div>
  );
}
