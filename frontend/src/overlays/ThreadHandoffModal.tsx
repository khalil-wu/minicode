import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { createRoot } from "react-dom/client";
import { AlertTriangle, Check, Copy, GitBranch, LoaderCircle, RefreshCw, X } from "../lib/icons";
import { getAppLocale, LanguageProvider, useI18n } from "../i18n";
import { useFocusTrap } from "../hooks/useFocusTrap";
import { useWorkbenchFocusGuard } from "../hooks/useWorkbenchFocusGuard";
import { apiBase, authHeaders, fetchWithTimeout } from "../protocol/api";
import { HandoffLocalBranchSelection } from "../lib/handoff-worktree-confirmation";
import {
  clearBackgroundHandoffTask,
  collectClientHandoffGuards,
  createInitialHandoffSteps,
  setBackgroundHandoffTask,
  useClientHandoffGuards,
  validateHandoffBranchName,
  type ClientHandoffGuard,
  type HandoffStepState,
  type HandoffTargetMode,
} from "../lib/thread-handoff-state";
import { pushToast } from "./ToastContainer";
import "./ThreadHandoffModal.css";

export interface HandoffPreflightCheck {
  code: string;
  severity: string;
  message: string;
  details?: Record<string, unknown>;
}

export interface HandoffPreflightPayload {
  conversation_id?: string;
  target?: "local" | "worktree";
  direction?: string;
  source?: { path?: string; branch?: string; head?: string };
  destination?: { path?: string; branch?: string };
  main_checkout?: { path?: string; branch?: string; head?: string };
  checks?: HandoffPreflightCheck[];
  allowed?: boolean;
  fingerprint?: string;
  dirty_action?: "block" | "stash" | string;
  reuse_branch?: boolean;
  local_branches?: string[];
  local_checkout_branch?: string;
  supports_custom_branch?: boolean;
  supports_reuse_worktree?: boolean;
  reuse_existing_worktree?: boolean;
}

export interface ManagedWorktreeSummary {
  path: string;
  branch?: string;
  repo_root?: string;
  conversation_ids?: string[];
}

export interface HandoffModalExecutionOutcome {
  ok: boolean;
  cancelled?: boolean;
  backgrounded?: boolean;
  error?: string;
  message?: string;
  recoveryRequired?: boolean;
}

export interface ThreadHandoffModalController {
  conversationId: string;
  taskName: string;
  initialTarget: "local" | "worktree";
  initialPreflight: HandoffPreflightPayload;
  initialPreflightMessage?: string;
  onPreflight(params: {
    target: "local" | "worktree";
    dirtyAction?: "block" | "stash";
    localBranch?: string;
    branchName?: string;
    existingWorktreePath?: string;
  }): Promise<{ data: HandoffPreflightPayload; message: string }>;
  onExecute(params: {
    target: "local" | "worktree";
    fingerprint: string;
    dirtyAction: "block" | "stash";
    localBranch?: string;
    reuseBranch?: boolean;
    branchName?: string;
    existingWorktreePath?: string;
  }): Promise<{ ok: boolean; message: string; recoveryRequired?: boolean }>;
  /**
   * Interrupts a running turn when the user confirms handing off a running
   * chat (Codex threadHandoff.runningWarning). Resolves with the command
   * outcome; the modal re-runs preflight afterwards so the backend sees a
   * fresh fingerprint without the turn.running blocker.
   */
  onInterruptRunningTurn?(): Promise<{ ok: boolean; message?: string }>;
  onClose(outcome: HandoffModalExecutionOutcome): void;
}

const isImeComposing = (event: ReactKeyboardEvent<HTMLElement>): boolean =>
  event.nativeEvent.isComposing
  || Boolean((event as unknown as { isComposing?: boolean }).isComposing)
  || event.keyCode === 229
  || event.nativeEvent.keyCode === 229
  || event.key === "Process";

function ThreadHandoffModalView({
  conversationId,
  taskName,
  initialTarget,
  initialPreflight,
  initialPreflightMessage,
  onPreflight,
  onExecute,
  onInterruptRunningTurn,
  onClose,
}: ThreadHandoffModalController) {
  const { t: tr, formatMessage } = useI18n();
  const titleId = useId();
  const subtitleId = useId();
  const dialogRef = useFocusTrap(true);
  useWorkbenchFocusGuard(true);

  const [target, setTarget] = useState<"local" | "worktree">(initialTarget);
  const [targetMode, setTargetMode] = useState<HandoffTargetMode>(
    initialTarget === "local" ? "local" : "new-worktree",
  );
  const [preflight, setPreflight] = useState<HandoffPreflightPayload>(initialPreflight);
  const [preflightMessage, setPreflightMessage] = useState(initialPreflightMessage ?? "");
  const [preflightBusy, setPreflightBusy] = useState(false);

  const [localBranch, setLocalBranch] = useState(initialPreflight.local_checkout_branch ?? "");
  const [customBranch, setCustomBranch] = useState(initialPreflight.destination?.branch ?? "");
  const [managedWorktrees, setManagedWorktrees] = useState<ManagedWorktreeSummary[]>([]);
  const [selectedWorktreePath, setSelectedWorktreePath] = useState("");
  const managedWorktreesCacheRef = useRef<ManagedWorktreeSummary[] | null>(null);

  const [phase, setPhase] = useState<"configure" | "executing" | "failed" | "done">("configure");
  const [steps, setSteps] = useState<HandoffStepState[]>([]);
  const [executionError, setExecutionError] = useState("");
  const [recoveryRequired, setRecoveryRequired] = useState(false);
  const [copiedError, setCopiedError] = useState(false);
  const lastFailureOutcomeRef = useRef<HandoffModalExecutionOutcome | null>(null);

  const clientGuards: ClientHandoffGuard[] = useClientHandoffGuards(conversationId);

  // Codex BWia.M caches list-worktrees independently of the selected destination.
  useEffect(() => {
    if (targetMode !== "reuse-worktree") return;
    if (managedWorktreesCacheRef.current) return;
    let active = true;
    const controller = new AbortController();
    void fetchWithTimeout(new URL("/api/settings/worktrees/managed", apiBase()), { headers: authHeaders(), signal: controller.signal })
      .then((res) => (res.ok ? res.json() : null))
      .then((payload) => {
        if (!active || !payload || typeof payload !== "object") return;
        const list = Array.isArray((payload as { worktrees?: unknown }).worktrees)
          ? ((payload as { worktrees: ManagedWorktreeSummary[] }).worktrees)
          : [];
        managedWorktreesCacheRef.current = list;
        setManagedWorktrees(list);
        setSelectedWorktreePath((current) => list.some((item) => item.path === current) ? current : list[0]?.path ?? "");
      })
      .catch(() => {});
    return () => { active = false; controller.abort(); };
  }, [targetMode]);

  const checks = Array.isArray(preflight.checks) ? preflight.checks : [];
  const blockingChecks = checks.filter((check) => check.severity === "blocking");
  const hardBlockingChecks = blockingChecks.filter(
    (check) => check.code !== "source.dirty" && check.code !== "turn.running",
  );
  const dirtyBlockingChecks = blockingChecks.filter((check) => check.code === "source.dirty");
  const hasDirtyBlock = !preflight.allowed && dirtyBlockingChecks.length > 0 && hardBlockingChecks.length === 0;
  const serverRunningTurn = blockingChecks.some((check) => check.code === "turn.running");
  const runningWarning = clientGuards.some((guard) => guard.code === "client.streaming") || serverRunningTurn;
  const warningChecks = checks.filter((check) => check.severity === "warning");
  const blockingClientGuards = clientGuards.filter((g) => g.severity === "blocking");
  const visibleClientGuards = clientGuards.filter((g) => g.code !== "client.streaming");
  const onlyRunningBlock = !preflight.allowed && hardBlockingChecks.length === 0 && !hasDirtyBlock && runningWarning;

  const defaultDestinationBranch = preflight.destination?.branch ?? "";
  const supportsCustomBranch = Boolean(preflight.supports_custom_branch || initialPreflight.supports_custom_branch);
  const supportsReuseWorktree = Boolean(preflight.supports_reuse_worktree || initialPreflight.supports_reuse_worktree);
  const branchValidation = useMemo(() => {
    if (!supportsCustomBranch || targetMode !== "new-worktree" || preflight.reuse_branch || !customBranch.trim()) {
      return { valid: true, level: "ok" as const };
    }
    const existing = preflight.local_branches ?? [];
    const checkedOut = managedWorktrees.map((wt) => wt.branch).filter((b): b is string => Boolean(b));
    return validateHandoffBranchName(customBranch, {
      existingBranches: customBranch.trim() === defaultDestinationBranch ? [] : existing,
      checkedOutBranches: checkedOut,
      allowExisting: customBranch.trim() === defaultDestinationBranch,
    });
  }, [supportsCustomBranch, targetMode, preflight.reuse_branch, preflight.local_branches, customBranch, defaultDestinationBranch, managedWorktrees]);

  const progressTitle = target === "local"
    ? formatMessage({ id: "localConversation.threadHandoff.progress.local.title", defaultMessage: "Handing off to local" })
    : formatMessage({ id: "localConversation.threadHandoff.progress.worktree.title", defaultMessage: "Handing off to worktree" });
  const successTitle = target === "local"
    ? formatMessage({ id: "localConversation.threadHandoff.success.local.title", defaultMessage: "Handed-off to local" })
    : formatMessage({ id: "localConversation.threadHandoff.success.worktree.title", defaultMessage: "Handed-off to worktree" });
  const errorTitle = target === "local"
    ? formatMessage({ id: "localConversation.threadHandoff.error.local.title", defaultMessage: "Hand-off to local failed" })
    : formatMessage({ id: "localConversation.threadHandoff.error.worktree.title", defaultMessage: "Hand-off to worktree failed" });
  const warningTitle = target === "local"
    ? formatMessage({ id: "localConversation.threadHandoff.warning.local.title", defaultMessage: "Hand-off to local needs attention" })
    : formatMessage({ id: "localConversation.threadHandoff.warning.worktree.title", defaultMessage: "Hand-off to worktree needs attention" });
  const dialogTitle = phase === "executing"
    ? progressTitle
    : phase === "failed"
      ? (recoveryRequired ? warningTitle : errorTitle)
      : phase === "done"
        ? successTitle
        : hasDirtyBlock
          ? tr("检测到未提交改动")
          : target === "local"
            ? tr("将“{name}”移到本地检出？", { name: taskName })
            : tr("将“{name}”移到隔离工作区？", { name: taskName });

  const sourceBranchLabel = preflight.source?.branch
    ? tr("当前分支：{branch}", {
      branch: `${preflight.source.branch}${preflight.destination?.branch ? ` → ${preflight.destination.branch}` : ""}`,
    })
    : tr("核对前置检查与目标工作区选项。");
  const successBranch = target === "local"
    ? (preflight.source?.branch || preflight.destination?.branch || "")
    : (preflight.destination?.branch || preflight.source?.branch || preflight.local_checkout_branch || "");
  const successSubtitle = target === "local"
    ? formatMessage(
      { id: "localConversation.threadHandoff.success.local.subtitle", defaultMessage: "You are now working on {branch} locally." },
      { branch: successBranch },
    )
    : (targetMode === "reuse-worktree" && supportsReuseWorktree
      ? formatMessage(
        { id: "localConversation.threadHandoff.success.existingWorktree.subtitle", defaultMessage: "You are now working on {worktreeBranch} in a worktree." },
        { worktreeBranch: successBranch },
      )
      : formatMessage(
        { id: "localConversation.threadHandoff.success.newWorktree.subtitle", defaultMessage: "You are now working on {worktreeBranch} in a new worktree." },
        { worktreeBranch: successBranch },
      ));
  const dialogSubtitle = phase === "executing"
    ? formatMessage({
      id: "localConversation.threadHandoff.progress.subtitle",
      defaultMessage: "Hang tight, this may take a few moments. You can close this modal, we’ll let you know when the hand-off is finished.",
    })
    : phase === "done"
      ? successSubtitle
      : sourceBranchLabel;

  const confirmationSummary = useMemo(() => {
    if (hasDirtyBlock) {
      return tr("将已跟踪和未跟踪文件暂存，并在目标工作区恢复。发生冲突时暂存内容保留，可手动恢复。");
    }
    const base = target === "local"
      ? tr("移除干净的隔离工作区，并把本地检出切换到此任务分支。")
      : targetMode === "reuse-worktree" && supportsReuseWorktree && selectedWorktreePath
        ? tr("将此任务移交至所选托管 Worktree（{path}）。", { path: selectedWorktreePath })
        : preflight.reuse_branch
          ? tr("在 Worktree 中继续分支 {branch}。", { branch: preflight.destination?.branch ?? "" })
          : tr("为此任务创建干净、隔离的 Worktree。");
    return [base, ...warningChecks.map((check) => check.message)].join("\n\n");
  }, [hasDirtyBlock, target, targetMode, supportsReuseWorktree, selectedWorktreePath, preflight.reuse_branch, preflight.destination?.branch, warningChecks, tr]);

  const runPreflightAgain = async (options: {
    nextTarget?: "local" | "worktree";
    dirtyAction?: "block" | "stash";
    nextLocalBranch?: string;
    branchName?: string;
    existingWorktreePath?: string;
  }) => {
    const resolvedTarget = options.nextTarget ?? target;
    setPreflightBusy(true);
    setExecutionError("");
    try {
      const result = await onPreflight({
        target: resolvedTarget,
        dirtyAction: options.dirtyAction,
        localBranch: options.nextLocalBranch,
        branchName: options.branchName,
        existingWorktreePath: options.existingWorktreePath,
      });
      setTarget(resolvedTarget);
      setPreflight(result.data);
      setPreflightMessage(result.message);
      if (result.data.local_checkout_branch) {
        setLocalBranch(result.data.local_checkout_branch);
      }
      if (result.data.destination?.branch) {
        setCustomBranch(result.data.destination.branch);
      }
      return result;
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      setExecutionError(msg);
      return null;
    } finally {
      setPreflightBusy(false);
    }
  };

  const handleStashAndContinue = async () => {
    const updated = await runPreflightAgain({
      dirtyAction: "stash",
      ...(targetMode === "reuse-worktree" && supportsReuseWorktree && selectedWorktreePath
        ? { existingWorktreePath: selectedWorktreePath }
        : {}),
    });
    if (updated && !updated.data.allowed) {
      const blockingChecksAfterStash = (updated.data.checks ?? []).filter(
        (check) => check.severity === "blocking" && check.code !== "turn.running",
      );
      if (blockingChecksAfterStash.length > 0) {
        const blockingMessage = blockingChecksAfterStash.map((check) => check.message).join("\n") || updated.message;
        pushToast(blockingMessage, "warning", 6000);
        onClose({ ok: false, error: blockingMessage });
      }
    }
  };

  const handleConfirmMove = async () => {
    if (phase === "executing" || preflightBusy) return;
    if (targetMode === "reuse-worktree") {
      if (managedWorktrees.length === 0 || !selectedWorktreePath) {
        setExecutionError(tr("暂无可复用的托管 Worktree，请切回“新建 Worktree”以创建隔离工作树。"));
        return;
      }
      if (!supportsReuseWorktree) {
        setExecutionError(tr("复用指定已有 Worktree 目录需要后端移交命令扩展 `existing_worktree_path` 参数；请切回“新建 Worktree”以执行当前后端支持的隔离移交。"));
        return;
      }
    }
    if (!branchValidation.valid) {
      setExecutionError(branchValidation.message || tr("分支名不合法。"));
      return;
    }
    if (blockingClientGuards.length > 0) {
      setExecutionError(blockingClientGuards.map((g) => g.message).join("\n"));
      return;
    }

    let activePreflight = preflight;
    const isReusingExistingWorktree = targetMode === "reuse-worktree" && supportsReuseWorktree && Boolean(selectedWorktreePath);
    const runningTurnBlocking = (activePreflight.checks ?? []).some(
      (check) => check.code === "turn.running" && check.severity === "blocking",
    );
    if (runningTurnBlocking || clientGuards.some((guard) => guard.code === "client.streaming")) {
      // Codex interrupts the active response when the user confirms a handoff
      // for a running chat; the backend requires the run to settle before it
      // admits the workspace mutation, so stop it and refresh the fingerprint.
      const stopped = await onInterruptRunningTurn?.() ?? { ok: false };
      const refreshed = await runPreflightAgain({
        nextTarget: target,
        dirtyAction: activePreflight.dirty_action === "stash" ? "stash" : "block",
        ...(activePreflight.reuse_branch && localBranch && localBranch !== activePreflight.local_checkout_branch
          ? { nextLocalBranch: localBranch }
          : {}),
        ...(isReusingExistingWorktree ? { existingWorktreePath: selectedWorktreePath } : {}),
      });
      if (!refreshed) return;
      if (!refreshed.data.allowed) {
        const refreshedChecks = refreshed.data.checks ?? [];
        const refreshedBlocking = refreshedChecks.filter((check) => check.severity === "blocking");
        const stillDirtyOnly = refreshedBlocking.length > 0
          && refreshedBlocking.every((check) => check.code === "source.dirty");
        if (!stillDirtyOnly) {
          const blockingMessage = refreshedBlocking
            .map((check) => check.message)
            .join("\n") || (stopped.message || refreshed.message);
          setExecutionError(blockingMessage);
          pushToast(blockingMessage, "warning", 6000);
        }
        return;
      }
      activePreflight = refreshed.data;
    }
    if (isReusingExistingWorktree) {
      const needsRefresh =
        !activePreflight.reuse_existing_worktree
        || activePreflight.destination?.path !== selectedWorktreePath
        || !activePreflight.allowed;
      if (needsRefresh) {
        const refreshed = await runPreflightAgain({
          nextTarget: "worktree",
          dirtyAction: activePreflight.dirty_action === "stash" ? "stash" : "block",
          existingWorktreePath: selectedWorktreePath,
        });
        if (!refreshed) return;
        if (!refreshed.data.allowed) {
          const refreshedChecks = refreshed.data.checks ?? [];
          const refreshedDirtyOnly = refreshedChecks.some(
            (check) => check.code === "source.dirty" && check.severity === "blocking",
          );
          if (!refreshedDirtyOnly) {
            const blockingMessage = refreshedChecks
              .filter((check) => check.severity === "blocking")
              .map((check) => check.message)
              .join("\n") || refreshed.message;
            setExecutionError(blockingMessage);
            pushToast(blockingMessage, "warning", 6000);
          }
          return;
        }
        activePreflight = refreshed.data;
      }
    } else if (targetMode === "new-worktree" && activePreflight.reuse_existing_worktree) {
      const refreshed = await runPreflightAgain({
        nextTarget: "worktree",
        dirtyAction: activePreflight.dirty_action === "stash" ? "stash" : "block",
      });
      if (!refreshed) return;
      if (!refreshed.data.allowed) {
        const blockingMessage = (refreshed.data.checks ?? [])
          .filter((check) => check.severity === "blocking")
          .map((check) => check.message)
          .join("\n") || refreshed.message;
        setExecutionError(blockingMessage);
        pushToast(blockingMessage, "warning", 6000);
        return;
      }
      activePreflight = refreshed.data;
    } else if (activePreflight.reuse_branch && localBranch && localBranch !== activePreflight.local_checkout_branch) {
      const refreshed = await runPreflightAgain({
        dirtyAction: activePreflight.dirty_action === "stash" ? "stash" : "block",
        nextLocalBranch: localBranch,
      });
      if (!refreshed) return;
      if (!refreshed.data.allowed) {
        const blockingMessage = (refreshed.data.checks ?? [])
          .filter((check) => check.severity === "blocking")
          .map((check) => check.message)
          .join("\n") || refreshed.message;
        pushToast(blockingMessage, "warning", 6000);
        onClose({ ok: false, error: blockingMessage });
        return;
      }
      activePreflight = refreshed.data;
    }

    const currentClientGuards = collectClientHandoffGuards(conversationId).filter((guard) => guard.severity === "blocking");
    if (currentClientGuards.length > 0) {
      setExecutionError(currentClientGuards.map((guard) => guard.message).join("\n"));
      return;
    }

    const includeStash = activePreflight.dirty_action === "stash";
    const initialSteps = createInitialHandoffSteps(includeStash, target, {
      reuseExistingWorktree: isReusingExistingWorktree && targetMode === "reuse-worktree",
      branch: target === "local"
        ? (activePreflight.local_checkout_branch || activePreflight.source?.branch || "")
        : (customBranch.trim() || activePreflight.destination?.branch || ""),
    });
    const executingSteps: HandoffStepState[] = initialSteps.map((step) =>
      step.id === (includeStash ? "stash" : "prepare")
        ? { ...step, status: "active" }
        : step,
    );
    setPhase("executing");
    setSteps(executingSteps);
    setExecutionError("");
    setRecoveryRequired(false);
    lastFailureOutcomeRef.current = null;
    setBackgroundHandoffTask({
      conversationId,
      taskName,
      target,
      status: "running",
      steps: executingSteps,
      updatedAt: Date.now(),
    });

    try {
      const result = await onExecute({
        target,
        fingerprint: activePreflight.fingerprint ?? "",
        dirtyAction: includeStash ? "stash" : "block",
        localBranch: activePreflight.reuse_branch ? activePreflight.local_checkout_branch : undefined,
        reuseBranch: activePreflight.reuse_branch,
        ...(supportsCustomBranch && targetMode === "new-worktree" && !activePreflight.reuse_branch && customBranch.trim()
          ? { branchName: customBranch.trim() }
          : {}),
        ...(isReusingExistingWorktree ? { existingWorktreePath: selectedWorktreePath } : {}),
      });
      if (result.ok) {
        const doneSteps: HandoffStepState[] = initialSteps.map((step) => ({
          ...step,
          status: step.status === "skipped" ? "skipped" : "done",
        }));
        setSteps(doneSteps);
        setPhase("done");
        setBackgroundHandoffTask({
          conversationId,
          taskName,
          target,
          status: "completed",
          steps: doneSteps,
          message: result.message,
          updatedAt: Date.now(),
        });
        window.setTimeout(() => clearBackgroundHandoffTask(conversationId), 8000);
        onClose({ ok: true, message: result.message });
      } else {
        const failedSteps: HandoffStepState[] = initialSteps.map((step) => {
          if (step.id === "preflight") return { ...step, status: "done" };
          if (step.id === "checkout" || step.id === "prepare") {
            return { ...step, status: result.recoveryRequired ? "error" : "rolled_back" };
          }
          return step;
        });
        const failureMsg = result.message || formatMessage({
          id: "localConversation.threadHandoff.toast.error",
          defaultMessage: "Chat handoff failed",
        });
        lastFailureOutcomeRef.current = {
          ok: false,
          error: failureMsg,
          message: failureMsg,
          recoveryRequired: result.recoveryRequired,
        };
        setSteps(failedSteps);
        setPhase("failed");
        setExecutionError(failureMsg);
        setRecoveryRequired(Boolean(result.recoveryRequired));
        setBackgroundHandoffTask({
          conversationId,
          taskName,
          target,
          status: "failed",
          steps: failedSteps,
          message: failureMsg,
          updatedAt: Date.now(),
        });
        window.setTimeout(() => clearBackgroundHandoffTask(conversationId), 8000);
      }
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      const rolledSteps: HandoffStepState[] = initialSteps.map((step) =>
        step.id === "preflight"
          ? { ...step, status: "done" }
          : step.status === "skipped"
            ? step
            : { ...step, status: "rolled_back" },
      );
      lastFailureOutcomeRef.current = { ok: false, error: msg, message: msg };
      setSteps(rolledSteps);
      setPhase("failed");
      setExecutionError(msg);
      setBackgroundHandoffTask({
        conversationId,
        taskName,
        target,
        status: "failed",
        steps: rolledSteps,
        message: msg,
        updatedAt: Date.now(),
      });
      window.setTimeout(() => clearBackgroundHandoffTask(conversationId), 8000);
    }
  };

  const handleContinueInBackground = () => {
    pushToast(
      formatMessage({
        id: "localConversation.threadHandoff.progress.subtitle",
        defaultMessage: "Hang tight, this may take a few moments. You can close this modal, we’ll let you know when the hand-off is finished.",
      }),
      "info",
      4000,
    );
    onClose({ ok: false, backgrounded: true });
  };

  const handleCopyError = () => {
    if (!executionError) return;
    void navigator.clipboard?.writeText(executionError).then(() => {
      setCopiedError(true);
      window.setTimeout(() => setCopiedError(false), 1800);
    }).catch(() => {});
  };

  const handleDismiss = () => {
    if (phase === "executing") {
      handleContinueInBackground();
      return;
    }
    if (phase === "failed" && lastFailureOutcomeRef.current) {
      onClose(lastFailureOutcomeRef.current);
      return;
    }
    onClose({ ok: false, cancelled: true });
  };

  const isUnsupportedTargetMode = targetMode === "reuse-worktree" && (!supportsReuseWorktree || !selectedWorktreePath);
  const needsReusePreflightRefresh =
    (targetMode === "reuse-worktree"
      && supportsReuseWorktree
      && Boolean(selectedWorktreePath)
      && (!preflight.reuse_existing_worktree || preflight.destination?.path !== selectedWorktreePath))
    || (targetMode === "new-worktree" && Boolean(preflight.reuse_existing_worktree));
  const canMove = Boolean(
    (preflight.allowed || needsReusePreflightRefresh || onlyRunningBlock)
    && !preflightBusy
    && phase !== "executing"
    && !isUnsupportedTargetMode
    && branchValidation.valid
    && blockingClientGuards.length === 0,
  );

  return (
    <div
      className="mc-handoff-backdrop"
      onClick={handleDismiss}
    >
      <div
        ref={dialogRef}
        className="mc-handoff-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={subtitleId}
        tabIndex={-1}
        data-testid="thread-handoff-modal"
        onClick={(event) => event.stopPropagation()}
        onKeyDown={(event) => {
          if (event.key !== "Escape") return;
          if (isImeComposing(event)) {
            event.stopPropagation();
            return;
          }
          if (event.defaultPrevented) return;
          event.preventDefault();
          event.stopPropagation();
          handleDismiss();
        }}
      >
        <div className="mc-handoff-header">
          <div className="mc-handoff-title-group">
            <h2 id={titleId}>
              <GitBranch size={18} className="mc-handoff-title-icon" aria-hidden="true" />
              <span>{dialogTitle}</span>
            </h2>
            <p id={subtitleId} className="mc-handoff-subtitle">
              {dialogSubtitle}
            </p>
          </div>
          <button
            type="button"
            className="mc-icon-btn"
            aria-label={tr("关闭")}
            onClick={handleDismiss}
          >
            <X size={16} aria-hidden="true" />
          </button>
        </div>

        {phase === "configure" && !hasDirtyBlock && (
          <>
            {target === "worktree" && (
              <div className="mc-handoff-modes" role="radiogroup" aria-label={tr("移交目标")}>
                <button
                  type="button"
                  role="radio"
                  aria-checked={targetMode === "new-worktree"}
                  className="mc-handoff-mode-btn"
                  data-active={targetMode === "new-worktree" ? "true" : "false"}
                  onClick={() => { setTargetMode("new-worktree"); setExecutionError(""); }}
                >
                  <strong>{tr("新建 Worktree")}</strong>
                  <span>{tr("独立隔离工作树")}</span>
                </button>
                <button
                  type="button"
                  role="radio"
                  aria-checked={targetMode === "reuse-worktree"}
                  className="mc-handoff-mode-btn"
                  data-active={targetMode === "reuse-worktree" ? "true" : "false"}
                  onClick={() => { setTargetMode("reuse-worktree"); setExecutionError(""); }}
                >
                  <strong>{tr("复用已有 Worktree")}</strong>
                  <span>{tr("选择托管工作树")}</span>
                </button>
              </div>
            )}

            <div className="mc-handoff-card">
              {preflight.reuse_branch && Array.isArray(preflight.local_branches) && preflight.local_branches.length > 0 ? (
                <HandoffLocalBranchSelection
                  message={confirmationSummary}
                  branches={preflight.local_branches}
                  initialBranch={localBranch || preflight.local_branches[0]}
                  onSelect={(branch) => setLocalBranch(branch)}
                />
              ) : (
                <div>{confirmationSummary}</div>
              )}

              {targetMode === "new-worktree" && !preflight.reuse_branch && (
                <div className="mc-handoff-field">
                  <label htmlFor={supportsCustomBranch ? "mc-handoff-branch-input" : undefined}>
                    {tr("目标分支名")}
                  </label>
                  {supportsCustomBranch ? (
                    <>
                      <input
                        id="mc-handoff-branch-input"
                        type="text"
                        autoFocus
                        value={customBranch}
                        placeholder="codex/task-branch"
                        aria-invalid={!branchValidation.valid}
                        onChange={(event) => setCustomBranch(event.target.value)}
                        onKeyDown={(event) => {
                          if (event.key !== "Enter" || isImeComposing(event)) return;
                          event.preventDefault();
                          if (canMove) void handleConfirmMove();
                        }}
                      />
                      {branchValidation.message && (
                        <p className="mc-handoff-validation" data-level={branchValidation.level} role={branchValidation.level === "error" ? "alert" : "status"}>
                          {branchValidation.message}
                        </p>
                      )}
                    </>
                  ) : (
                    <>
                      <code data-testid="handoff-readonly-branch">
                        {defaultDestinationBranch || tr("由后端自动生成隔离分支")}
                      </code>
                      <p className="mc-handoff-subtitle">
                        {tr("隔离工作树目标分支名由后端自动分配（只读展示）。")}
                      </p>
                    </>
                  )}
                </div>
              )}

              {targetMode === "reuse-worktree" && (
                <div className="mc-handoff-field">
                  <label>{tr("可复用 Worktree 列表")}</label>
                  {managedWorktrees.length === 0 ? (
                    <p className="mc-handoff-subtitle" role="status">
                      {tr("暂无可复用的托管 Worktree，请切回“新建 Worktree”继续移交。")}
                    </p>
                  ) : (
                    <>
                      <div className="mc-handoff-list" role="listbox" aria-label={tr("托管工作树")}>
                        {managedWorktrees.map((wt) => (
                          <button
                            key={wt.path}
                            type="button"
                            role="option"
                            aria-selected={selectedWorktreePath === wt.path}
                            className="mc-handoff-list-item"
                            data-active={selectedWorktreePath === wt.path ? "true" : "false"}
                            onClick={() => setSelectedWorktreePath(wt.path)}
                          >
                            <span><GitBranch size={12} aria-hidden="true" /> {wt.branch || "(detached)"}</span>
                            <code>{wt.path}</code>
                          </button>
                        ))}
                      </div>
                      <p className="mc-handoff-subtitle" role="status" data-testid={supportsReuseWorktree ? "handoff-reuse-ready-hint" : undefined}>
                        {supportsReuseWorktree
                          ? tr("将在前置检查通过后复用所选托管 Worktree 目录。")
                          : tr("复用已有 Worktree 路径需要后端扩展 `existing_worktree_path` 协议支持；请切回“新建 Worktree”立即执行。")}
                      </p>
                    </>
                  )}
                </div>
              )}

            </div>
          </>
        )}

        {(hasDirtyBlock || hardBlockingChecks.length > 0 || runningWarning || visibleClientGuards.length > 0) && phase === "configure" && (
          <div className="mc-handoff-checks" data-testid="handoff-preflight-checks">
            {hasDirtyBlock && (
              <div className="mc-handoff-check" data-severity="warning">
                <AlertTriangle size={15} aria-hidden="true" />
                <span>{confirmationSummary}</span>
              </div>
            )}
            {hardBlockingChecks.map((check, idx) => (
              <div key={`${check.code}:${idx}`} className="mc-handoff-check" data-severity="blocking" role="alert">
                <AlertTriangle size={15} aria-hidden="true" />
                <span>{check.message}</span>
              </div>
            ))}
            {runningWarning && (
              <div className="mc-handoff-check" data-severity="warning" role="status" data-testid="handoff-running-warning">
                <AlertTriangle size={15} aria-hidden="true" />
                <span>
                  {formatMessage({
                    id: "localConversation.threadHandoff.runningWarning",
                    defaultMessage: "This chat is running, so handing it off will interrupt the current response",
                  })}
                </span>
              </div>
            )}
            {visibleClientGuards.map((guard) => (
              <div key={guard.code} className="mc-handoff-check" data-severity={guard.severity} role={guard.severity === "blocking" ? "alert" : "status"}>
                <AlertTriangle size={15} aria-hidden="true" />
                <span>{guard.message}</span>
              </div>
            ))}
          </div>
        )}

        {(phase === "executing" || phase === "failed" || phase === "done") && (
          <div className="mc-handoff-card" data-testid="handoff-step-timeline">
            <ul className="mc-handoff-steps">
              {steps.map((step) => (
                <li key={step.id} className="mc-handoff-step" data-status={step.status}>
                  {step.status === "active" ? (
                    <LoaderCircle size={14} className="animate-spin" aria-hidden="true" />
                  ) : step.status === "done" ? (
                    <Check size={14} aria-hidden="true" />
                  ) : step.status === "error" || step.status === "rolled_back" ? (
                    <AlertTriangle size={14} aria-hidden="true" />
                  ) : (
                    <span aria-hidden="true">•</span>
                  )}
                  <span>{step.label}</span>
                  <span className="mc-handoff-step-badge">
                    {step.status === "done" ? tr("已完成")
                      : step.status === "active" ? tr("执行中…")
                        : step.status === "skipped" ? tr("已跳过")
                          : step.status === "rolled_back" ? tr("已回滚")
                            : step.status === "error" ? tr("失败")
                              : tr("待执行")}
                  </span>
                </li>
              ))}
            </ul>
          </div>
        )}

        {executionError && (
          <div className="mc-handoff-error-box" role="alert">
            <strong>{recoveryRequired ? warningTitle : errorTitle}</strong>
            <pre>{executionError}</pre>
            <div>
              <button type="button" className="mc-handoff-btn" onClick={handleCopyError}>
                <Copy size={13} aria-hidden="true" />
                <span>{copiedError ? tr("已复制") : tr("复制错误详情")}</span>
              </button>
            </div>
          </div>
        )}

        {!preflight.allowed && !hasDirtyBlock && !executionError && preflightMessage && phase === "configure" && (
          <div className="mc-handoff-error-box" role="alert">
            <pre>{preflightMessage}</pre>
          </div>
        )}

        <div className="mc-handoff-footer">
          {phase === "executing" ? (
            <button
              type="button"
              className="mc-handoff-btn"
              data-testid="handoff-background-close"
              onClick={handleContinueInBackground}
            >
              {formatMessage({
                id: "localConversation.threadHandoff.warning.close",
                defaultMessage: "Close",
              })}
            </button>
          ) : hasDirtyBlock ? (
            <>
              <button type="button" className="mc-handoff-btn" disabled={preflightBusy} onClick={() => onClose({ ok: false, cancelled: true })}>
                {tr("取消")}
              </button>
              <button type="button" className="mc-handoff-btn" data-danger="true" disabled={preflightBusy} onClick={() => { void handleStashAndContinue(); }}>
                {preflightBusy ? <LoaderCircle size={13} className="animate-spin" aria-hidden="true" /> : null}
                <span>{tr("暂存后继续")}</span>
              </button>
            </>
          ) : (
            <>
              <button type="button" className="mc-handoff-btn" disabled={preflightBusy} onClick={handleDismiss}>
                {phase === "failed"
                  ? formatMessage({ id: "localConversation.threadHandoff.error.close", defaultMessage: "Close" })
                  : tr("取消")}
              </button>
              {phase === "failed" && (
                <button
                  type="button"
                  className="mc-handoff-btn"
                  disabled={preflightBusy}
                  onClick={() => {
                    lastFailureOutcomeRef.current = null;
                    setPhase("configure");
                    void runPreflightAgain({
                      dirtyAction: preflight.dirty_action === "stash" ? "stash" : "block",
                      ...(targetMode === "reuse-worktree" && supportsReuseWorktree && selectedWorktreePath
                        ? { existingWorktreePath: selectedWorktreePath }
                        : {}),
                    });
                  }}
                >
                  <RefreshCw size={13} aria-hidden="true" />
                  <span>{formatMessage({ id: "localConversation.threadHandoff.error.retry", defaultMessage: "Try again" })}</span>
                </button>
              )}
              {phase !== "failed" && (
                <button
                  type="button"
                  className="mc-handoff-btn"
                  data-primary="true"
                  disabled={!canMove}
                  onClick={() => { void handleConfirmMove(); }}
                >
                  {preflightBusy ? <LoaderCircle size={13} className="animate-spin" aria-hidden="true" /> : null}
                  <span>{tr("移动任务")}</span>
                </button>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );
}

export function openThreadHandoffModal(
  controller: Omit<ThreadHandoffModalController, "onClose">,
): Promise<HandoffModalExecutionOutcome> {
  return new Promise<HandoffModalExecutionOutcome>((resolve) => {
    const host = document.createElement("div");
    host.setAttribute("data-thread-handoff-modal-root", "true");
    document.body.appendChild(host);
    const root = createRoot(host);
    let settled = false;
    const finish = (outcome: HandoffModalExecutionOutcome) => {
      if (settled) return;
      settled = true;
      root.unmount();
      host.remove();
      resolve(outcome);
    };
    root.render(
      <LanguageProvider locale={getAppLocale()}>
        <ThreadHandoffModalView {...controller} onClose={finish} />
      </LanguageProvider>,
    );
  });
}
