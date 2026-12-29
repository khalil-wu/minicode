import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { AlertTriangle, LoaderCircle, RotateCcw } from "../lib/icons";
import { useAppStore } from "../stores";
import type { AppStore, ConversationMeta } from "../stores/types";
import { getAppLocale, useI18n } from "../i18n";
import {
  fetchWorkspaceGitWorktree,
  fetchWorkspaceGitWorktreeSnapshots,
  restoreWorkspaceGitWorktree,
  type WorktreeSnapshotEntry,
} from "../protocol/workspace";
import { isDesktop, ptyRestart } from "../desktop/runtime";
import { sendClientCommandAwaitResult } from "../protocol/ws-outbox";
import { basename, canonicalWorkspacePath, isInternalConversationName } from "../lib/workspace-display";
import { projectWorkspaceRoots } from "../lib/project-registry";
import { workspaceRootsEqual } from "../lib/workspace-path";
import { pushToast } from "../overlays/ToastContainer";

export type WorktreeBannerState =
  | { kind: "hidden" }
  | { kind: "restorable"; snapshot: WorktreeSnapshotEntry; repoRoot: string; missingPath: string }
  | { kind: "gone"; missingPath: string }
  | { kind: "error"; message: string };

export const WORKTREE_RESTORED_EVENT = "minicode:worktree-restored";

const MANAGED_WORKTREE_PATH_RE = /(?:^|\/)(?:\.(?:minicode|codex)\/worktrees|\.worktrees)\/[^/]+/i;

export const isManagedWorktreePath = (path: string | null | undefined): boolean => {
  const normalized = String(path || "").trim().replace(/\\/g, "/");
  return Boolean(normalized && MANAGED_WORKTREE_PATH_RE.test(normalized));
};

type ConversationWorktreeFields = ConversationMeta & {
  worktreeRepoRoot?: string;
  worktree_repo_root?: string;
  repoRoot?: string;
  repo_root?: string;
  sourceWorkspace?: string;
  source_workspace?: string;
};

export function resolveWorktreeOrigin(
  conversation: ConversationMeta | undefined,
  state: Pick<AppStore, "workingDirectory" | "recentWorkspaces" | "conversations">,
): { worktreePath: string; candidateRoots: string[]; isIsolatedWorktree: boolean } {
  const worktreePath = (
    conversation?.worktreePath
    || (conversation?.gitIsolated ? conversation?.executionCwd || conversation?.workspaceRoot : "")
    || ""
  ).trim();
  if (!worktreePath) {
    return { worktreePath: "", candidateRoots: [], isIsolatedWorktree: false };
  }

  const ext = conversation as ConversationWorktreeFields | undefined;
  const candidates: string[] = [];
  const pushCandidate = (value: string | null | undefined) => {
    const trimmed = String(value || "").trim();
    if (!trimmed) return;
    if (workspaceRootsEqual(trimmed, worktreePath)) return;
    if (isManagedWorktreePath(trimmed)) return;
    if (candidates.some((existing) => workspaceRootsEqual(existing, trimmed))) return;
    candidates.push(trimmed);
  };

  // 1. Explicit repo-root hints supplied by backend conversation summary if present.
  pushCandidate(ext?.worktreeRepoRoot);
  pushCandidate(ext?.worktree_repo_root);
  pushCandidate(ext?.repoRoot);
  pushCandidate(ext?.repo_root);
  pushCandidate(ext?.sourceWorkspace);
  pushCandidate(ext?.source_workspace);

  // 2. Non-worktree workspaceRoot on the conversation itself.
  pushCandidate(conversation?.workspaceRoot);

  // 3. Legacy `<repo>/.minicode/worktrees/conv_*` path extraction.
  const legacyCanonical = canonicalWorkspacePath(worktreePath);
  if (legacyCanonical && !workspaceRootsEqual(legacyCanonical, worktreePath)) {
    pushCandidate(legacyCanonical);
  }

  // 4. Project matched by conversation.projectId.
  const recentProjects = state.recentWorkspaces ?? [];
  if (conversation?.projectId) {
    const byProjectId = recentProjects.find((project) => workspaceRootsEqual(project.path, conversation.projectId));
    if (byProjectId) {
      for (const root of projectWorkspaceRoots(byProjectId)) pushCandidate(root);
    }
    pushCandidate(conversation.projectId);
  }

  // 5. Modern `~/.minicode/worktrees/<short-hash>/<repo>` or `~/.codex/worktrees/<hash>/<repo>`:
  // prioritize known project/conversation roots whose folder basename matches `<repo>`.
  const leafName = basename(worktreePath);
  const hasMeaningfulRepoLeaf = Boolean(leafName && !isInternalConversationName(leafName));
  const knownRoots: string[] = [];
  for (const project of recentProjects) {
    for (const root of projectWorkspaceRoots(project)) knownRoots.push(root);
  }
  if (state.workingDirectory) knownRoots.push(state.workingDirectory);
  for (const conv of state.conversations ?? []) {
    if (conv.workspaceRoot) knownRoots.push(conv.workspaceRoot);
  }
  if (hasMeaningfulRepoLeaf) {
    for (const root of knownRoots) {
      if (basename(root).toLowerCase() === leafName.toLowerCase()) {
        pushCandidate(root);
      }
    }
  }

  // 6. Remaining known non-worktree roots as fallback candidates (e.g. `~/.minicode/worktrees/<conv_id>`).
  for (const root of knownRoots) {
    pushCandidate(root);
  }

  const isIsolatedWorktree = Boolean(
    conversation?.gitIsolated
    || isManagedWorktreePath(worktreePath)
    || (legacyCanonical && !workspaceRootsEqual(worktreePath, legacyCanonical))
    || (conversation?.worktreePath?.trim() && candidates.length > 0),
  );

  return { worktreePath, candidateRoots: candidates, isIsolatedWorktree };
}

const bannerByConversation = new Map<string, WorktreeBannerState>();
const restoringConversationIds = new Set<string>();
const bannerListeners = new Set<() => void>();
const HIDDEN_BANNER: WorktreeBannerState = { kind: "hidden" };

const notifyBannerListeners = () => {
  for (const listener of bannerListeners) listener();
};

const setConversationBannerState = (conversationId: string, next: WorktreeBannerState) => {
  const key = conversationId.trim();
  if (!key) return;
  if (next.kind === "hidden") {
    if (!bannerByConversation.has(key)) return;
    bannerByConversation.delete(key);
  } else {
    bannerByConversation.set(key, next);
  }
  notifyBannerListeners();
};

const subscribeBannerState = (listener: () => void) => {
  bannerListeners.add(listener);
  return () => { bannerListeners.delete(listener); };
};

export const getLostWorktreeState = (conversationId?: string | null): WorktreeBannerState | null => {
  const key = String(conversationId || "").trim();
  if (!key) return null;
  const state = bannerByConversation.get(key);
  if (!state || state.kind === "hidden" || state.kind === "error") return null;
  return state;
};

export const getLostWorktreeBlockReason = (conversationId?: string | null): string | null => {
  const lost = getLostWorktreeState(conversationId);
  if (!lost) return null;
  const isEn = getAppLocale() === "en-US";
  if (lost.kind === "restorable") {
    return isEn
      ? "This chat's worktree was cleaned up. Restore the worktree before sending."
      : "当前会话的工作树已被清理，请先恢复工作树后再发送消息。";
  }
  return isEn
    ? "This chat's working directory no longer exists."
    : "当前会话的工作目录已不存在，无法继续发送。";
};

export const resetWorktreeRestoreStateForTests = (): void => {
  bannerByConversation.clear();
  restoringConversationIds.clear();
  notifyBannerListeners();
};

async function resyncConversationTerminals(conversationId: string, restoredPath: string): Promise<void> {
  const store = useAppStore.getState();
  const ownedSessions = (store.terminalSessions ?? []).filter(
    (session) => session.conversationId === conversationId && session.status !== "exited" && !session.exitedAt,
  );
  if (ownedSessions.length > 0) {
    if (isDesktop()) {
      await Promise.allSettled(
        ownedSessions.map(async (session) => {
          const replacement = await ptyRestart(session.id, conversationId, restoredPath ? { cwd: restoredPath } : undefined);
          if (replacement) {
            const latest = useAppStore.getState();
            latest.removeTerminalSession(session.id);
            latest.upsertTerminalSession({
              id: replacement.sessionId,
              conversationId: replacement.conversationId || conversationId,
              pid: replacement.pid,
              shell: replacement.shell,
              cwd: replacement.cwd,
              status: "running",
              createdAt: Date.now(),
              terminalMode: "pty",
            });
          }
        }),
      );
    } else {
      await Promise.allSettled(
        ownedSessions.map((session) =>
          sendClientCommandAwaitResult(
            {
              type: "terminal.restart",
              session_id: session.id,
              conversation_id: conversationId,
              workspace_root: restoredPath,
            },
            "terminal.restart",
          ),
        ),
      );
    }
  }
}

export async function restoreTrackedWorktree(
  conversationId: string,
): Promise<{ ok: boolean; path?: string; error?: string }> {
  const key = conversationId.trim();
  const isEn = getAppLocale() === "en-US";
  const pick = (zh: string, en: string) => (isEn ? en : zh);
  const current = bannerByConversation.get(key);
  if (!key || !current || current.kind !== "restorable") {
    return { ok: false, error: pick("没有可恢复的工作树快照", "No restorable worktree snapshot") };
  }
  if (restoringConversationIds.has(key)) {
    return { ok: false, error: pick("正在恢复工作树", "Worktree restore already in progress") };
  }
  restoringConversationIds.add(key);
  notifyBannerListeners();
  try {
    const restored = await restoreWorkspaceGitWorktree(
      current.repoRoot,
      current.snapshot.id,
      current.missingPath,
      { worktreePath: current.missingPath, repoRoot: current.repoRoot },
    );
    if (!restored.restored) {
      throw new Error(restored.error || pick("恢复工作树失败", "Failed to restore worktree"));
    }
    const restoredPath = restored.path || current.missingPath;
    const store = useAppStore.getState();
    if (restoredPath && (!store.conversationId || store.conversationId === key)) {
      store.setWorkingDirectory(restoredPath);
    }
    store.requestGitChanges();
    store.invalidateGitOverview(restoredPath);
    store.invalidateGitOverview(current.repoRoot);
    setConversationBannerState(key, HIDDEN_BANNER);
    void resyncConversationTerminals(key, restoredPath);
    if (typeof window !== "undefined") {
      window.dispatchEvent(new CustomEvent(WORKTREE_RESTORED_EVENT, {
        detail: {
          conversationId: key,
          path: restoredPath,
          repoRoot: current.repoRoot,
          branch: restored.branch,
        },
      }));
    }
    pushToast(pick("工作树已恢复", "Worktree restored"), "success", 3000);
    return { ok: true, path: restoredPath };
  } catch (error) {
    const message = error instanceof Error ? error.message : pick("恢复工作树失败", "Failed to restore worktree");
    pushToast(message, "error", 5000);
    return { ok: false, error: message };
  } finally {
    restoringConversationIds.delete(key);
    notifyBannerListeners();
  }
}

export function WorktreeRestoreBanner() {
  const { t: tr, locale } = useI18n();
  const pick = useCallback((zh: string, en: string) => (locale === "en-US" ? en : zh), [locale]);
  const conversationId = useAppStore((state) => state.conversationId);
  const isConnected = useAppStore((state) => state.isConnected);
  const workingDirectory = useAppStore((state) => state.workingDirectory);
  const recentWorkspaces = useAppStore((state) => state.recentWorkspaces);
  const conversations = useAppStore((state) => state.conversations);
  const conversation = conversations.find((item) => item.id === conversationId);
  const [retryToken, setRetryToken] = useState(0);
  const activeCheckId = useRef(0);

  const banner = useSyncExternalStore(
    subscribeBannerState,
    () => (conversationId ? bannerByConversation.get(conversationId) ?? HIDDEN_BANNER : HIDDEN_BANNER),
    () => HIDDEN_BANNER,
  );
  const restoring = useSyncExternalStore(
    subscribeBannerState,
    () => Boolean(conversationId && restoringConversationIds.has(conversationId)),
    () => false,
  );

  const { worktreePath, candidateRoots, isIsolatedWorktree } = resolveWorktreeOrigin(conversation, {
    workingDirectory,
    recentWorkspaces,
    conversations,
  });
  const candidateRootsKey = candidateRoots.join("\0");
  const activeCheckout = workspaceRootsEqual(worktreePath, workingDirectory);

  const checkWorktreeStatus = useCallback(async () => {
    if (!isConnected || !conversationId || !isIsolatedWorktree || !worktreePath) {
      if (conversationId) setConversationBannerState(conversationId, HIDDEN_BANNER);
      return;
    }
    const seq = ++activeCheckId.current;
    const rootsToProbe = candidateRootsKey ? candidateRootsKey.split("\0") : [];
    let lastError: unknown = null;
    let succeededCount = 0;

    try {
      // After a handoff the active checkout owns the workspace API. A request
      // against the old root can return 409 even when the checkout exists.
      if (activeCheckout || rootsToProbe.length === 0) {
        let present = false;
        try {
          const directInfo = await fetchWorkspaceGitWorktree(worktreePath);
          if (seq !== activeCheckId.current) return;
          present = Boolean(
            directInfo.is_git_repo
            && (!directInfo.worktrees?.length
              || directInfo.worktrees.some((entry) => workspaceRootsEqual(entry.path, worktreePath))),
          );
        } catch {
          if (seq !== activeCheckId.current) return;
          // Deleted checkouts can still be recovered via their source repo.
        }
        if (present) {
          setConversationBannerState(conversationId, HIDDEN_BANNER);
          return;
        }
      }
      if (rootsToProbe.length === 0) {
        const snapshotsResult = await fetchWorkspaceGitWorktreeSnapshots(worktreePath, conversationId, { worktreePath });
        if (seq !== activeCheckId.current) return;
        const matched = snapshotsResult.snapshots.find((snap) =>
          (snap.conversation_id && snap.conversation_id === conversationId)
          || (snap.original_path && workspaceRootsEqual(snap.original_path, worktreePath)),
        );
        setConversationBannerState(
          conversationId,
          matched
            ? { kind: "restorable", snapshot: matched, repoRoot: worktreePath, missingPath: worktreePath }
            : { kind: "gone", missingPath: worktreePath },
        );
        return;
      }

      for (const candidateRoot of rootsToProbe) {
        let present = false;
        let statusError: unknown = null;
        try {
          const info = await fetchWorkspaceGitWorktree(candidateRoot);
          if (seq !== activeCheckId.current) return;
          succeededCount += 1;
          present = Boolean(
            info.worktrees?.some((entry) => workspaceRootsEqual(entry.path, worktreePath)),
          );
        } catch (error) {
          if (seq !== activeCheckId.current) return;
          statusError = error;
          lastError = error;
        }
        if (present) {
          setConversationBannerState(conversationId, HIDDEN_BANNER);
          return;
        }
        try {
          const snapshotsResult = await fetchWorkspaceGitWorktreeSnapshots(candidateRoot, conversationId, {
            worktreePath,
            repoRoot: candidateRoot,
          });
          if (seq !== activeCheckId.current) return;
          succeededCount += 1;
          const matched = snapshotsResult.snapshots.find((snap) =>
            (snap.conversation_id && snap.conversation_id === conversationId)
            || (snap.original_path && workspaceRootsEqual(snap.original_path, worktreePath)),
          );
          if (matched) {
            setConversationBannerState(conversationId, {
              kind: "restorable",
              snapshot: matched,
              repoRoot: candidateRoot,
              missingPath: worktreePath,
            });
            return;
          }
        } catch (error) {
          if (seq !== activeCheckId.current) return;
          if (!statusError) lastError = error;
        }
      }

      if (seq !== activeCheckId.current) return;
      if (succeededCount === 0 && lastError) {
        setConversationBannerState(conversationId, {
          kind: "error",
          message: lastError instanceof Error
            ? lastError.message
            : pick("无法检查工作树状态", "Couldn't check worktree status"),
        });
        return;
      }
      setConversationBannerState(conversationId, { kind: "gone", missingPath: worktreePath });
    } catch (error) {
      if (seq !== activeCheckId.current) return;
      setConversationBannerState(conversationId, {
        kind: "error",
        message: error instanceof Error ? error.message : pick("无法检查工作树状态", "Couldn't check worktree status"),
      });
    }
  }, [isConnected, conversationId, isIsolatedWorktree, activeCheckout, candidateRootsKey, worktreePath, pick]);

  useEffect(() => {
    void checkWorktreeStatus();
    return () => {
      activeCheckId.current += 1;
    };
  }, [checkWorktreeStatus, retryToken]);

  const handleRestore = async () => {
    if (!conversationId || banner.kind !== "restorable" || restoring) return;
    await restoreTrackedWorktree(conversationId);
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
              ? pick("已移除此聊天的工作树以节省磁盘空间，请先恢复后再继续发送", "This chat's worktree was removed to save disk space. Restore it before sending.")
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
