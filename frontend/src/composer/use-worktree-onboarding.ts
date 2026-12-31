import { useCallback, useEffect, useState } from "react";
import { isDesktop } from "../desktop/runtime";
import { workspaceRootsEqual } from "../lib/workspace-path";
import { settingsRequest } from "../protocol/settings-host";
import { useAppStore } from "../stores";
import { selectDraftWorktree } from "../stores/conversation-drafts";

// Codex desktop 49173, 299998.0b017fe3c7.js NBb7. Keep the source
// expression in sync across locales, including its word boundaries.
const worktreePrompt = /\b(?:worktrees?|parallel|another task|separate task|isolat(?:e|ed|ion)|keep my changes|without disturbing)\b/i;
const stateKey = "worktree-onboarding-state-v1";
type OnboardingState = "eligible" | "succeeded" | "dismissed";

function readState(): OnboardingState {
  try {
    const state = localStorage.getItem(stateKey);
    if (state === "dismissed" || state === "succeeded") return state;
    if (localStorage.getItem("minicode:worktree-tip-dismissed:v1") === "1") return "dismissed";
  } catch { /* Storage is optional. */ }
  return "eligible";
}

export function useWorktreeOnboarding(enabled: boolean) {
  const [state, setState] = useState(readState);
  const [verifiedDraft, setVerifiedDraft] = useState<string | null>(null);
  const matches = useAppStore(s => worktreePrompt.test(s.draft.trim()));
  const git = useAppStore(s => s.workspaceGit);
  const draft = useAppStore(s => s.activeConversationDraftId ? s.conversationDrafts[s.activeConversationDraftId] : undefined);
  const root = useAppStore(s => s.workingDirectory);
  const managed = useAppStore(s => !!s.conversationId && s.conversations.some(c =>
    c.id === s.conversationId && c.gitIsolated && !!c.worktreePath));
  const local = isDesktop() && !window.__MINICODE_RUNTIME__?.remoteHost;
  const candidate = enabled && local && matches && state === "eligible"
    && draft?.bindWorkspace && !draft.worktree && !draft.materializing && !draft.creationCommandId && !draft.conversationId
    && git && !git.error && git.isGitRepo !== false && !git.isWorktree && (git.isGitRepo || git.branch)
    && root && workspaceRootsEqual(root, git.currentPath) && workspaceRootsEqual(root, draft.workspaceRoot)
    ? draft.id : null;

  const finish = useCallback((value: "succeeded" | "dismissed") => {
    setState(value);
    try { localStorage.setItem(stateKey, value); } catch { /* Retain the session state. */ }
  }, []);

  useEffect(() => {
    if (local && managed && state === "eligible") finish("succeeded");
  }, [local, managed, state, finish]);

  useEffect(() => {
    const sync = (event: StorageEvent) => {
      if (event.key === stateKey) setState(readState());
    };
    window.addEventListener("storage", sync);
    return () => window.removeEventListener("storage", sync);
  }, []);

  useEffect(() => {
    setVerifiedDraft(null);
    if (!candidate) return;
    const controller = new AbortController();
    void settingsRequest<{ worktrees: unknown[] }>("local", "read-worktrees-managed", undefined, controller.signal)
      .then(data => {
        if (controller.signal.aborted || !Array.isArray(data?.worktrees)) return;
        if (data.worktrees.length) finish("succeeded");
        else setVerifiedDraft(candidate);
      })
      .catch(() => { /* Loading, cancellation and failed reads are not evidence of an empty list. */ });
    return () => controller.abort();
  }, [candidate, finish]);

  if (!candidate || candidate !== verifiedDraft) return null;
  return {
    onDismiss: () => finish("dismissed"),
    onNewWorktree: () => {
      if (!selectDraftWorktree(candidate, { baseBranch: git?.branch || undefined })) return;
      const input = Array.from(document.querySelectorAll<HTMLElement>("[data-composer-input]"))
        .find(node => !node.closest("[hidden], [inert], [aria-hidden='true']"));
      input?.focus({ preventScroll: true });
    },
  };
}
