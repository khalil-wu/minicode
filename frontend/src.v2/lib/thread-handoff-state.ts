import { useSyncExternalStore } from "react";
import { getAppLocale } from "../i18n";

export interface HandoffStoreSnapshot {
  conversationId?: string | null;
  messages?: Array<{ role?: string; queueState?: unknown }>;
  conversationMessages?: Record<string, Array<{ role?: string; queueState?: unknown }>>;
  getVisibleMessages?: (conversationId: string) => Array<{ role?: string; queueState?: unknown }>;
  attachments?: Array<{ status?: string }>;
  conversationWorkbenchStates?: Record<string, { attachments?: Array<{ status?: string }> }>;
  isStreaming?: boolean;
  conversationStreaming?: Record<string, boolean>;
}

let storeSnapshotGetter: (() => HandoffStoreSnapshot | null) | null = null;
let unsubscribeStore: (() => void) | null = null;
const storeListeners = new Set<() => void>();

function notifyStoreListeners(): void {
  for (const listener of storeListeners) listener();
}

export function registerHandoffStoreSnapshotGetter(
  getter: (() => HandoffStoreSnapshot | null) | null,
  subscribe?: (listener: () => void) => () => void,
): void {
  unsubscribeStore?.();
  storeSnapshotGetter = getter;
  unsubscribeStore = getter && subscribe ? subscribe(notifyStoreListeners) : null;
  notifyStoreListeners();
}

function subscribeStore(listener: () => void): () => void {
  storeListeners.add(listener);
  return () => { storeListeners.delete(listener); };
}

function getStoreSnapshot(): HandoffStoreSnapshot | null {
  return storeSnapshotGetter?.() ?? null;
}

export function useClientHandoffGuards(conversationId: string): ClientHandoffGuard[] {
  // Codex BWia.ed reads subscribed conversation state for its running-turn guard.
  const snapshot = useSyncExternalStore(subscribeStore, getStoreSnapshot, getStoreSnapshot);
  return collectClientHandoffGuards(conversationId, snapshot);
}

export type HandoffTargetMode = "local" | "new-worktree" | "reuse-worktree";

export type HandoffStepId = "preflight" | "stash" | "prepare" | "checkout" | "bind";
export type HandoffStepStatus = "pending" | "active" | "done" | "skipped" | "error" | "rolled_back";

export interface HandoffStepState {
  id: HandoffStepId;
  label: string;
  status: HandoffStepStatus;
  detail?: string;
}

export interface HandoffBranchValidation {
  valid: boolean;
  level: "ok" | "warning" | "error";
  code?: "empty" | "invalid_chars" | "leading_or_trailing" | "double_dot" | "lock_suffix" | "checked_out" | "exists" | "default_branch";
  message?: string;
}

export interface ClientHandoffGuard {
  code: "client.queued_messages" | "client.uploading_attachments" | "client.streaming";
  severity: "warning" | "blocking";
  message: string;
}

export interface BackgroundHandoffTask {
  conversationId: string;
  taskName: string;
  target: "local" | "worktree";
  status: "running" | "completed" | "failed";
  steps: HandoffStepState[];
  message?: string;
  updatedAt: number;
}

const DEFAULT_PROTECTED_BRANCHES = new Set(["main", "master", "HEAD"]);

export function validateHandoffBranchName(
  rawName: string,
  options?: {
    existingBranches?: readonly string[];
    checkedOutBranches?: readonly string[];
    allowExisting?: boolean;
  },
): HandoffBranchValidation {
  const isEn = getAppLocale() === "en-US";
  const branch = rawName.trim();
  if (!branch) {
    return {
      valid: false,
      level: "error",
      code: "empty",
      message: isEn ? "Branch name is required." : "分支名不能为空。",
    };
  }
  if (
    branch.startsWith("/")
    || branch.endsWith("/")
    || branch.startsWith(".")
    || branch.endsWith(".")
    || branch.startsWith("-")
    || branch.includes("//")
    || branch.includes("/.")
  ) {
    return {
      valid: false,
      level: "error",
      code: "leading_or_trailing",
      message: isEn
        ? "Branch name cannot start/end with '/', '.', or '-' or contain '//'."
        : "分支名不能以 '/'、'.' 或 '-' 开头/结尾，也不能包含 '//'。",
    };
  }
  if (branch.includes("..") || branch.includes("@{")) {
    return {
      valid: false,
      level: "error",
      code: "double_dot",
      message: isEn ? "Branch name cannot contain '..' or '@{'." : "分支名不能包含 '..' 或 '@{'。",
    };
  }
  if (/[\s~^:?*[\]\\]/.test(branch) || /[\u0000-\u001f\u007f]/.test(branch)) {
    return {
      valid: false,
      level: "error",
      code: "invalid_chars",
      message: isEn
        ? "Branch name contains invalid Git ref characters."
        : "分支名包含非法的 Git 引用字符或空格。",
    };
  }
  if (branch.endsWith(".lock")) {
    return {
      valid: false,
      level: "error",
      code: "lock_suffix",
      message: isEn ? "Branch name cannot end with '.lock'." : "分支名不能以 '.lock' 结尾。",
    };
  }
  if (options?.checkedOutBranches?.includes(branch)) {
    return {
      valid: false,
      level: "error",
      code: "checked_out",
      message: isEn
        ? `Branch '${branch}' is already checked out in another worktree.`
        : `分支 “${branch}” 已被其他 Worktree 检出。`,
    };
  }
  if (!options?.allowExisting && options?.existingBranches?.includes(branch)) {
    return {
      valid: false,
      level: "error",
      code: "exists",
      message: isEn
        ? `Branch '${branch}' already exists.`
        : `同名分支 “${branch}” 已存在，请更换名称或选择复用。`,
    };
  }
  if (DEFAULT_PROTECTED_BRANCHES.has(branch)) {
    return {
      valid: true,
      level: "warning",
      code: "default_branch",
      message: isEn
        ? `Targeting default branch '${branch}'. Consider using a dedicated task branch.`
        : `当前指向默认分支 “${branch}”，建议使用独立任务分支以隔离改动。`,
    };
  }
  return { valid: true, level: "ok" };
}

export function collectClientHandoffGuards(
  conversationId: string,
  explicitSnapshot?: HandoffStoreSnapshot | null,
): ClientHandoffGuard[] {
  const isEn = getAppLocale() === "en-US";
  const state = explicitSnapshot !== undefined ? explicitSnapshot : storeSnapshotGetter?.() ?? null;
  if (!state) return [];
  const guards: ClientHandoffGuard[] = [];

  const isActive = state.conversationId === conversationId;
  const messages = state.getVisibleMessages
    ? state.getVisibleMessages(conversationId)
    : (isActive ? (state.messages ?? []) : (state.conversationMessages?.[conversationId] ?? []));
  const queuedCount = messages.filter((item) => item.role === "user" && item.queueState === "queued").length;
  if (queuedCount > 0) {
    guards.push({
      code: "client.queued_messages",
      severity: "blocking",
      // Codex fw1C.O/usht.g6 blocks queued follow-ups before handing off.
      message: isEn
        ? "Send or remove queued messages before handing off this chat"
        : "发送或移除排队消息后再移交此会话。",
    });
  }

  const attachments = isActive
    ? (state.attachments ?? [])
    : (state.conversationWorkbenchStates?.[conversationId]?.attachments ?? []);
  const uploadingCount = attachments.filter((item) => item.status === "uploading").length;
  if (uploadingCount > 0) {
    guards.push({
      code: "client.uploading_attachments",
      severity: "blocking",
      message: isEn
        ? `${uploadingCount} pasted/attached file(s) are still uploading. Wait for upload completion before moving this thread.`
        : `当前仍有 ${uploadingCount} 个粘贴/上传中的附件未完成，请等待上传完成后再移交。`,
    });
  }

  const streaming = isActive
    ? Boolean(state.isStreaming)
    : Boolean(state.conversationStreaming?.[conversationId]);
  if (streaming) {
    guards.push({
      code: "client.streaming",
      severity: "blocking",
      message: isEn
        ? "This conversation currently has an active turn running. Wait for it to finish before moving."
        : "当前会话正在执行回复回合，请等待完成后再移交工作区。",
    });
  }

  return guards;
}

export function createInitialHandoffSteps(includeStash: boolean, target: "local" | "worktree"): HandoffStepState[] {
  const isEn = getAppLocale() === "en-US";
  return [
    {
      id: "preflight",
      label: isEn ? "Verify Git status & workspace fingerprint" : "校验 Git 状态与工作区指纹",
      status: "done",
    },
    {
      id: "stash",
      label: isEn ? "Stash tracked & untracked local changes" : "暂存未提交改动与未跟踪文件",
      status: includeStash ? "pending" : "skipped",
    },
    {
      id: "prepare",
      label: target === "worktree"
        ? (isEn ? "Create / prepare isolated worktree" : "创建或准备隔离 Worktree")
        : (isEn ? "Prepare main local checkout" : "准备本地主工作区"),
      status: "pending",
    },
    {
      id: "checkout",
      label: includeStash
        ? (isEn ? "Checkout target branch & restore patch" : "检出目标分支并恢复暂存补丁")
        : (isEn ? "Checkout target branch" : "检出目标分支"),
      status: "pending",
    },
    {
      id: "bind",
      label: isEn ? "Migrate thread binding & refresh workspace" : "迁移会话绑定并切换上下文",
      status: "pending",
    },
  ];
}

let backgroundTasks: Record<string, BackgroundHandoffTask> = {};
const listeners = new Set<() => void>();

function notifyListeners() {
  for (const listener of listeners) listener();
}

export function setBackgroundHandoffTask(task: BackgroundHandoffTask): void {
  backgroundTasks = { ...backgroundTasks, [task.conversationId]: task };
  notifyListeners();
}

export function clearBackgroundHandoffTask(conversationId: string): void {
  if (!(conversationId in backgroundTasks)) return;
  const next = { ...backgroundTasks };
  delete next[conversationId];
  backgroundTasks = next;
  notifyListeners();
}

export function getBackgroundHandoffTasks(): Record<string, BackgroundHandoffTask> {
  return backgroundTasks;
}

export function useBackgroundHandoffTask(conversationId: string | null | undefined): BackgroundHandoffTask | null {
  const snapshot = useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    () => backgroundTasks,
    () => backgroundTasks,
  );
  return conversationId ? (snapshot[conversationId] ?? null) : null;
}
