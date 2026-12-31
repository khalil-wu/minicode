import { useEffect, useId, useMemo, useRef, useState } from "react";
import { ChevronDown, ChevronRight, Info, Pin, SquarePen, Trash2 } from "../lib/icons";
import { useI18n } from "../i18n";
import { useAppStore } from "../stores";
import { desktop } from "../desktop/runtime";
import { currentSettingsHost, settingsRequest } from "../protocol/settings-host";
import { useSettingsHost } from "../hooks/useSettingsHost";
import { showConfirm } from "./DialogService";
import { isImeComposingEvent } from "../hooks/useFocusTrap";
import { ContextMenu } from "../components/ContextMenu";
import { SelectMenu } from "../components/SelectMenu";
import { Tip } from "../components/Tooltip";
import { pushToast } from "./ToastContainer";
import { SettingsSourceIcon } from "./SettingsSourceIcon";
import "./WorktreesTab.css";

type CreationPreference = "ask" | "always" | "dirty" | "never";
type RepositoryPreference = { repository: { host_id: string; common_dir: string; root: string }; preference: CreationPreference | null; cwd: string | null };
// Codex 26.1218 326149.88f6826a04.js btqX: worktreePreference.{ask,always,dirty,never}.
const creationPreferenceDefaultMessages: Record<CreationPreference, string> = {
  ask: "Ask when needed",
  always: "Always allow",
  dirty: "Allow when checkout is dirty",
  never: "Never create",
};
const CREATION_PREFERENCE_ORDER: readonly CreationPreference[] = ["ask", "always", "dirty", "never"];
type Preferences = { default_creation_preference: CreationPreference; confirm_before_delete: boolean; worktree_root: string; default_worktree_root: string; auto_cleanup_enabled: boolean; keep_count: number; upstream_refresh_mode: "best-effort" | "never" };
type ManagedWorktree = {
  path: string;
  repo_root: string;
  branch: string;
  pinned: boolean;
  conversation_ids: string[];
  can_remove: boolean;
  protection_reason: string;
  prune_reason?: string;
  last_cleanup_reason?: string;
  last_used_at?: string;
  has_local_changes?: boolean;
  changed_file_count?: number;
  staged_count?: number;
  unstaged_count?: number;
  untracked_count?: number;
};

type WorktreeDirtyCounts = Pick<ManagedWorktree, "changed_file_count" | "staged_count" | "unstaged_count" | "untracked_count">;

function normalizeCount(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.trunc(value) : undefined;
}

function resolveDirtyTotalCount(tree: WorktreeDirtyCounts): number | undefined {
  const explicit = normalizeCount(tree.changed_file_count);
  if (explicit !== undefined) return explicit;
  const staged = normalizeCount(tree.staged_count);
  const unstaged = normalizeCount(tree.unstaged_count);
  const untracked = normalizeCount(tree.untracked_count);
  if (staged === undefined && unstaged === undefined && untracked === undefined) return undefined;
  return (staged ?? 0) + (unstaged ?? 0) + (untracked ?? 0);
}

function isWorktreeDirty(tree: Pick<ManagedWorktree, "has_local_changes"> & WorktreeDirtyCounts): boolean {
  const total = resolveDirtyTotalCount(tree);
  return Boolean(tree.has_local_changes) || (total !== undefined && total > 0);
}

function formatDirtyWorktreeSummary(tree: WorktreeDirtyCounts, locale: string): { badge: string; detail: string } {
  const isEn = locale === "en-US";
  const staged = normalizeCount(tree.staged_count);
  const unstaged = normalizeCount(tree.unstaged_count);
  const untracked = normalizeCount(tree.untracked_count);
  const total = resolveDirtyTotalCount(tree);
  const breakdown: string[] = [];
  if (staged) breakdown.push(isEn ? `${staged} staged` : `已暂存 ${staged}`);
  if (unstaged) breakdown.push(isEn ? `${unstaged} unstaged` : `未暂存 ${unstaged}`);
  if (untracked) breakdown.push(isEn ? `${untracked} untracked` : `未跟踪 ${untracked}`);
  if (total !== undefined && total > 0) {
    const badge = isEn ? `${total} uncommitted` : `${total} 项未提交`;
    const base = isEn
      ? `${total} uncommitted ${total === 1 ? "file" : "files"}`
      : `共 ${total} 项未提交更改`;
    const detail = breakdown.length > 0
      ? (isEn ? `${base} (${breakdown.join(", ")})` : `${base}（${breakdown.join("、")}）`)
      : base;
    return { badge, detail };
  }
  return {
    badge: isEn ? "Uncommitted" : "有未提交更改",
    detail: isEn ? "Uncommitted local changes" : "存在未提交的本地更改",
  };
}
type PendingFocusAction =
  | { mode: "trigger"; element: HTMLElement }
  | { mode: "after-delete"; deletedPath: string; neighborPaths: string[] };
const EMPTY_CONVERSATIONS: never[] = [];
const describeError = (reason: unknown) => reason instanceof Error ? reason.message : String(reason);
const pathBasename = (value: string): string => value.split(/[\\/]/).filter(Boolean).pop() || value;

function protectionReasonMessage(
  reason: string,
  pinned: boolean,
  t: ReturnType<typeof useI18n>["t"],
  formatMessage: ReturnType<typeof useI18n>["formatMessage"],
  locale = "zh-CN",
): string | undefined {
  const isEn = locale === "en-US";
  if (!reason && !pinned) return undefined;
  const normalized = reason.trim().toLowerCase().replace(/_/g, "-");
  switch (normalized) {
    case "pinned":
      return formatMessage({ id: "settings.worktrees.row.manualDeletionPinned" });
    case "repository-not-trusted":
      return t("原仓库尚未受信任，无法删除此工作树");
    case "loaded-or-running-conversation":
      return t("有正在打开或运行中的聊天正在使用此工作树");
    case "loaded-workspace":
      return t("当前工作区正在使用此工作树");
    case "live-workspace-resources":
      return t("此工作树仍有活动中的终端或资源");
    case "live-agent":
      return t("有正在运行的子代理正在使用此工作树");
    case "checkout-not-prunable":
      return isEn
        ? "Worktree checkout could not be verified as lossless; auto-prune skipped to protect local changes."
        : "工作树未能通过无损快照等价核验，已跳过自动清理以保护本地改动。";
    case "index-locked":
      return isEn
        ? "Git index is locked (.git/index.lock); wait for running Git operations to finish before pruning."
        : "Git 索引文件已锁定，请等待其他 Git 操作结束后再清理。";
    case "uncommitted-changes":
      return isEn
        ? "Worktree contains uncommitted changes that were preserved during cleanup."
        : "工作树包含未提交更改，清理时已自动保留。";
    case "snapshot-failed":
      return isEn
        ? "Failed to capture a lossless recovery snapshot; automatic cleanup skipped."
        : "无法创建无损恢复快照，已跳过自动清理。";
    default:
      if (pinned) return formatMessage({ id: "settings.worktrees.row.manualDeletionPinned" });
      return reason ? (isEn ? "Protected" : "受保护") : undefined;
  }
}

function protectionReasonBadgeLabel(reason: string, locale = "zh-CN"): string {
  const isEn = locale === "en-US";
  const normalized = reason.trim().toLowerCase().replace(/_/g, "-");
  switch (normalized) {
    case "pinned":
      return isEn ? "Pinned" : "已置顶";
    case "repository-not-trusted":
      return isEn ? "Untrusted" : "未受信任";
    case "loaded-or-running-conversation":
      return isEn ? "Active chat" : "聊天运行中";
    case "loaded-workspace":
      return isEn ? "Active workspace" : "当前工作区";
    case "live-workspace-resources":
      return isEn ? "Resources active" : "资源占用中";
    case "live-agent":
      return isEn ? "Agent active" : "代理运行中";
    case "checkout-not-prunable":
      return isEn ? "Not prunable" : "不可自动清理";
    case "index-locked":
      return isEn ? "Index locked" : "索引已锁定";
    case "uncommitted-changes":
      return isEn ? "Uncommitted" : "有未提交更改";
    case "snapshot-failed":
      return isEn ? "Snapshot failed" : "快照失败";
    default:
      return isEn ? "Protected" : "受保护";
  }
}

function collectNeighborRowPaths(trigger: HTMLElement | null): string[] {
  if (!trigger) return [];
  const inventory = trigger.closest("#worktree-inventory");
  const currentRow = trigger.closest<HTMLElement>("[data-worktree-row]");
  if (!inventory || !currentRow) return [];
  const rows = Array.from(inventory.querySelectorAll<HTMLElement>("[data-worktree-row]"));
  const index = rows.indexOf(currentRow);
  if (index < 0) return [];
  const candidates = [rows[index + 1], rows[index - 1]]
    .map(row => row?.dataset.worktreePath ?? "")
    .filter(Boolean);
  return candidates;
}

const EPHEMERAL_WORKTREE_PATH_RE = /^(?:\/private)?\/(?:var\/folders|tmp)(?:\/|$)/i;

function isEphemeralWorktreePath(path: string | null | undefined): boolean {
  const normalized = (path ?? "").trim();
  return Boolean(normalized) && EPHEMERAL_WORKTREE_PATH_RE.test(normalized);
}

export function WorktreesTab({ active = true }: { active?: boolean }) {
  const { t, locale, formatMessage } = useI18n();
  const { hostId, selectedHost, selectHost } = useSettingsHost(active);
  const windowHost = currentSettingsHost();
  const hostMismatch = hostId !== windowHost.id;
  const conversations = useAppStore(state => active ? state.conversations : EMPTY_CONVERSATIONS);
  const [preferences, setPreferences] = useState<Preferences | null>(null);
  const [repositories, setRepositories] = useState<RepositoryPreference[]>([]);
  const [repositoriesExpanded, setRepositoriesExpanded] = useState(false);
  const repositoryListId = useId();
  const inventorySectionId = useId();
  const chatMenuId = useId();
  const [trees, setTrees] = useState<ManagedWorktree[]>([]);
  const [collapsedRepoGroups, setCollapsedRepoGroups] = useState<Set<string>>(() => new Set());
  const [chatMenu, setChatMenu] = useState<{ path: string; anchor: HTMLButtonElement; position: { x: number; y: number } } | null>(null);
  const [root, setRoot] = useState<string | null>(null);
  const [count, setCount] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  const [removing, setRemoving] = useState(false);
  const [confirmingAutoCleanupDisable, setConfirmingAutoCleanupDisable] = useState(false);
  const busy = saving || removing;
  const [loading, setLoading] = useState(active);
  const [revision, setRevision] = useState(0);
  const [hostActionError, setHostActionError] = useState("");
  const [openingHostWindow, setOpeningHostWindow] = useState(false);
  const hostIdRef = useRef(hostId);
  hostIdRef.current = hostId;
  const hostEpochRef = useRef(0);
  const readEpochRef = useRef(0);
  const readOperation = useRef<AbortController>();
  const removalOperation = useRef<symbol>();
  const autoCleanupConfirmOperation = useRef<symbol>();
  const pendingFocusRef = useRef<PendingFocusAction | null>(null);
  useEffect(() => {
    hostEpochRef.current += 1;
    readEpochRef.current += 1;
    readOperation.current?.abort();
    readOperation.current = undefined;
    removalOperation.current = undefined;
    autoCleanupConfirmOperation.current = undefined;
    pendingFocusRef.current = null;
    setPreferences(null);
    setRepositories([]);
    setTrees([]);
    setRoot(null);
    setCount(null);
    setError("");
    setHostActionError("");
    setSaving(false);
    setRemoving(false);
    setConfirmingAutoCleanupDisable(false);
    setChatMenu(null);
    setCollapsedRepoGroups(new Set());
  }, [hostId]);
  useEffect(() => {
    setRemoving(false);
    setConfirmingAutoCleanupDisable(false);
    setChatMenu(null);
    pendingFocusRef.current = null;
    return () => {
      removalOperation.current = undefined;
      autoCleanupConfirmOperation.current = undefined;
    };
  }, [active]);
  useEffect(() => {
    if (!chatMenu) return;
    const match = trees.find(item => item.path === chatMenu.path);
    if (!match || match.conversation_ids.length <= 1 || !chatMenu.anchor.isConnected) {
      setChatMenu(null);
    }
  }, [chatMenu, trees]);
  useEffect(() => {
    if (!active) {
      readOperation.current?.abort();
      setLoading(false);
      return;
    }
    const capturedHostId = hostId;
    const capturedHostEpoch = hostEpochRef.current;
    const readEpoch = ++readEpochRef.current;
    const controller = readOperation.current = new AbortController();
    const isCurrent = () =>
      !controller.signal.aborted
      && readEpochRef.current === readEpoch
      && hostEpochRef.current === capturedHostEpoch
      && hostIdRef.current === capturedHostId;
    setError("");
    setLoading(true);
    const reads = [
      settingsRequest<Preferences>(capturedHostId, "read-worktrees", undefined, controller.signal),
      settingsRequest<{ worktrees?: ManagedWorktree[] }>(capturedHostId, "read-worktrees-managed", undefined, controller.signal),
      settingsRequest<{ repositories?: RepositoryPreference[] }>(capturedHostId, "read-worktrees-repositories", undefined, controller.signal),
    ] as const;
    void Promise.all(reads).then(([next, managed, repositoryRules]) => {
      if (!isCurrent()) return;
      setRepositories(Array.isArray(repositoryRules?.repositories) ? repositoryRules.repositories : []);
      setPreferences(next);
      setTrees(Array.isArray(managed?.worktrees) ? managed.worktrees : []);
    }).catch(reason => {
      if (isCurrent()) setError(describeError(reason));
    });
    void Promise.allSettled(reads).then(() => {
      if (isCurrent()) setLoading(false);
      if (readOperation.current === controller) readOperation.current = undefined;
    });
    return () => controller.abort();
  }, [active, revision, hostId]);
  useEffect(() => {
    const pending = pendingFocusRef.current;
    if (!pending || removing) return;
    if (pending.mode === "trigger") {
      pendingFocusRef.current = null;
      if (pending.element.isConnected && !pending.element.hasAttribute("disabled")) {
        pending.element.focus({ preventScroll: true });
      }
      return;
    }
    if (loading) return;
    if (trees.some(tree => tree.path === pending.deletedPath)) return;
    pendingFocusRef.current = null;
    const inventory = document.getElementById("worktree-inventory");
    if (!inventory) return;
    const rows = Array.from(inventory.querySelectorAll<HTMLElement>("[data-worktree-row]"));
    const neighbor = pending.neighborPaths
      .map(candidate => rows.find(row => row.dataset.worktreePath === candidate))
      .find((row): row is HTMLElement => Boolean(row));
    const target = neighbor ?? inventory.querySelector<HTMLElement>("[data-worktree-inventory-heading]");
    target?.focus({ preventScroll: true });
  }, [loading, removing, trees]);
  const write = async (
    action: "update-worktrees" | "update-worktrees-repositories",
    patch: unknown,
    receive: (value: unknown) => void,
    errorMessage: string,
  ) => {
    const capturedHostId = hostIdRef.current;
    const capturedHostEpoch = hostEpochRef.current;
    // A read that started before this write could land after it and revert the
    // saved value; invalidate reads and reload once the write has settled.
    readEpochRef.current += 1;
    const interrupted = readOperation.current && !readOperation.current.signal.aborted;
    readOperation.current?.abort(); setLoading(false);
    setSaving(true); setError("");
    let saved = false;
    try {
      const result = await settingsRequest<unknown>(capturedHostId, action, patch);
      if (hostIdRef.current !== capturedHostId || hostEpochRef.current !== capturedHostEpoch) return false;
      receive(result);
      saved = true; setError("");
    } catch (reason) {
      if (hostIdRef.current !== capturedHostId || hostEpochRef.current !== capturedHostEpoch) return false;
      console.error("[worktrees] write_failed", { action, hostId: capturedHostId, patch, reason });
      setError(errorMessage);
    }
    finally {
      if (hostIdRef.current === capturedHostId && hostEpochRef.current === capturedHostEpoch) {
        const overlapped = readOperation.current && !readOperation.current.signal.aborted;
        readEpochRef.current += 1;
        readOperation.current?.abort(); readOperation.current = undefined;
        setLoading(false); setSaving(false);
        if (saved && (interrupted || overlapped)) setRevision(value => value + 1);
      }
    }
    return saved;
  };
  const save = (patch: Partial<Preferences>) => write(
    "update-worktrees",
    patch,
    value => {
      setPreferences(value as Preferences);
      if ("worktree_root" in patch) setRoot(null);
      if ("keep_count" in patch) setCount(null);
    },
    "keep_count" in patch ? t("无法保存自动删除保留数量。") : t("无法保存工作树偏好设置。"),
  );
  const saveRepository = (row: RepositoryPreference, preference: CreationPreference | null) =>
    write(
      "update-worktrees-repositories",
      { repository: row.repository, cwd: row.cwd, preference },
      value => {
        setRepositories((value as { repositories: RepositoryPreference[] }).repositories);
      },
      t("无法保存仓库工作树规则。"),
    );
  const remove = async (tree: ManagedWorktree, trigger?: HTMLElement | null) => {
    if (!active || removalOperation.current || busy || !tree.can_remove) return;
    const capturedHostId = hostIdRef.current;
    const operation = removalOperation.current = Symbol();
    const current = () => removalOperation.current === operation && hostIdRef.current === capturedHostId;
    const neighborPaths = collectNeighborRowPaths(trigger ?? null);
    setRemoving(true); setError("");
    const requestConfirm = async (isDirty: boolean, dirtyCounts: WorktreeDirtyCounts = tree) => {
      let dontAskAgain = false;
      const dirtySummary = isDirty ? formatDirtyWorktreeSummary(dirtyCounts, locale) : null;
      const confirmCopy = isDirty
        ? (locale === "en-US"
          ? "This worktree has uncommitted changes that you may lose. Deleting it removes its files and archives chats that use it as their workspace. A recovery snapshot will be saved before force-deleting this worktree."
          : "此工作树包含未提交的更改，删除后可能丢失。这将删除工作树中的文件并归档使用此工作树的聊天。删除前会先保存恢复快照，再强制删除此工作树。")
        : t("这将删除工作树中的文件并归档使用此工作树的聊天。删除前会保存快照，以便恢复。");
      const confirmed = await showConfirm({
        title: t("删除此工作树？"),
        confirmLabel: t("删除工作树"),
        danger: true,
        message: (
          <div className="settings-worktree-delete-copy">
            {dirtySummary && (
              <div className="settings-worktree-delete-warning" role="status">
                <strong>{dirtySummary.detail}</strong>
              </div>
            )}
            <p>{confirmCopy}</p>
            <code>{tree.path}</code>
            {!isDirty && (
              <label className="settings-worktree-delete-remember">
                <input type="checkbox" name="dontAskAgain" onChange={event => { dontAskAgain = event.target.checked; }} />
                <span>{t("不再询问")}</span>
              </label>
            )}
          </div>
        ),
      });
      return { confirmed, dontAskAgain };
    };
    const sendRemove = async (force: boolean) => {
      const payload = force ? { path: tree.path, force: true } : { path: tree.path };
      const result = await settingsRequest<{ removed: boolean; error?: string } & WorktreeDirtyCounts>(
        capturedHostId,
        "remove-worktree",
        payload,
      );
      if (!current()) return null;
      return result;
    };
    const isLocalChangesRejection = (message?: string) =>
      message === "Worktree has local changes" || Boolean(message && /local changes|uncommitted/i.test(message));
    try {
      let hasLocalChanges = isWorktreeDirty(tree);
      let dirtyCounts: WorktreeDirtyCounts = tree;
      const needsConfirm = hasLocalChanges || preferences?.confirm_before_delete !== false;
      if (needsConfirm) {
        const { confirmed, dontAskAgain } = await requestConfirm(hasLocalChanges, dirtyCounts);
        if (!current()) return;
        if (!confirmed) {
          if (trigger) pendingFocusRef.current = { mode: "trigger", element: trigger };
          return;
        }
        if (dontAskAgain) {
          const saved = await save({ confirm_before_delete: false });
          if (!current()) return;
          if (!saved) pushToast(formatMessage({ id: "settings.worktrees.delete.preferenceError", defaultMessage: "Couldn’t save your worktree deletion preference" }), "error");
        }
      }
      let result = await sendRemove(hasLocalChanges);
      if (!result || !current()) return;
      if (!result.removed && !hasLocalChanges && isLocalChangesRejection(result.error)) {
        // The worktree became dirty after the list was loaded: mark it dirty locally,
        // trigger an inventory refresh, and immediately offer the force-delete confirmation path.
        hasLocalChanges = true;
        dirtyCounts = {
          changed_file_count: result.changed_file_count ?? tree.changed_file_count,
          staged_count: result.staged_count ?? tree.staged_count,
          unstaged_count: result.unstaged_count ?? tree.unstaged_count,
          untracked_count: result.untracked_count ?? tree.untracked_count,
        };
        setTrees(previous => previous.map(item => item.path === tree.path ? { ...item, has_local_changes: true, ...dirtyCounts } : item));
        setRevision(value => value + 1);
        const { confirmed } = await requestConfirm(true, dirtyCounts);
        if (!current()) return;
        if (!confirmed) {
          setError(t("工作树有未提交的更改，无法删除。"));
          if (trigger) pendingFocusRef.current = { mode: "trigger", element: trigger };
          return;
        }
        result = await sendRemove(true);
        if (!result || !current()) return;
      }
      if (!result.removed) {
        if (isLocalChangesRejection(result.error)) {
          setTrees(previous => previous.map(item => item.path === tree.path ? { ...item, has_local_changes: true } : item));
          setRevision(value => value + 1);
        }
        throw new Error(isLocalChangesRejection(result.error) ? t("工作树有未提交的更改，无法删除。") : result.error || t("无法删除工作树。"));
      }
      pendingFocusRef.current = { mode: "after-delete", deletedPath: tree.path, neighborPaths };
      setRevision(value => value + 1);
    } catch (reason) {
      if (current()) {
        setError(describeError(reason));
        if (trigger) pendingFocusRef.current = { mode: "trigger", element: trigger };
      }
    }
    finally { if (current()) { removalOperation.current = undefined; setRemoving(false); } }
  };
  const commitRoot = () => {
    if (root === null || !preferences) return;
    if (root === preferences.worktree_root) {
      setRoot(null);
      return;
    }
    void save({ worktree_root: root });
  };
  const commitKeepCount = () => {
    if (count === null || !preferences) return;
    const trimmed = count.trim();
    if (!trimmed) {
      setCount(null);
      return;
    }
    const numeric = Number(trimmed);
    if (!Number.isFinite(numeric)) {
      setCount(null);
      return;
    }
    const nextCount = Math.max(1, Math.trunc(numeric));
    if (nextCount === preferences.keep_count) {
      setCount(null);
      return;
    }
    void save({ keep_count: nextCount });
  };
  const autoCleanupEnabled = preferences?.auto_cleanup_enabled ?? true;
  const toggleAutoCleanup = async () => {
    if (!preferences || busy || autoCleanupConfirmOperation.current) return;
    if (!preferences.auto_cleanup_enabled) {
      void save({ auto_cleanup_enabled: true });
      return;
    }
    const operation = autoCleanupConfirmOperation.current = Symbol();
    setConfirmingAutoCleanupDisable(true);
    let confirmed = false;
    let stillCurrent = false;
    try {
      confirmed = await showConfirm({
        title: t("停用工作树自动删除？"),
        message: t("关闭后，MiniCode 将停止自动清理旧工作树，需要自行管理磁盘空间。"),
        confirmLabel: t("停用自动删除"),
        cancelLabel: t("保持自动删除"),
      });
    } finally {
      stillCurrent = autoCleanupConfirmOperation.current === operation;
      if (stillCurrent) {
        autoCleanupConfirmOperation.current = undefined;
        setConfirmingAutoCleanupDisable(false);
      }
    }
    if (!stillCurrent || !confirmed) return;
    void save({ auto_cleanup_enabled: false });
  };
  const visibleTrees = useMemo(
    () => trees.filter(tree => !isEphemeralWorktreePath(tree.path) && !isEphemeralWorktreePath(tree.repo_root)),
    [trees],
  );
  const visibleRepositories = useMemo(
    () => repositories.filter(row => !isEphemeralWorktreePath(row.repository.root)),
    [repositories],
  );
  const isEmpty = preferences !== null && visibleTrees.length === 0;
  const savedRepositoryCount = visibleRepositories.filter(row => row.preference !== null).length;
  const repositoryName = (row: RepositoryPreference) => pathBasename(row.repository.root);
  const duplicateNames = new Set(visibleRepositories.map(repositoryName).filter((name, index, names) => names.indexOf(name) !== index));

  const treeGroups = useMemo(() => {
    const groups = new Map<string, { key: string; repoRoot: string | null; label: string; trees: ManagedWorktree[] }>();
    for (const tree of visibleTrees) {
      const repoRoot = tree.repo_root?.trim() || null;
      const key = repoRoot ?? "__unknown__";
      let group = groups.get(key);
      if (!group) {
        group = { key, repoRoot, label: repoRoot ? pathBasename(repoRoot) : t("未知仓库"), trees: [] };
        groups.set(key, group);
      }
      group.trees.push(tree);
    }
    const items = Array.from(groups.values());
    const nameCounts = new Map<string, number>();
    for (const group of items) {
      if (group.repoRoot) nameCounts.set(group.label, (nameCounts.get(group.label) ?? 0) + 1);
    }
    return items.map(group => ({
      ...group,
      displayLabel: group.repoRoot && (nameCounts.get(group.label) ?? 0) > 1 ? group.repoRoot : group.label,
    })).sort((a, b) => Number(a.repoRoot === null) - Number(b.repoRoot === null));
  }, [t, visibleTrees]);

  const conversationMap = useMemo(
    () => new Map(conversations.map(chat => [chat.id, chat])),
    [conversations],
  );

  const openChatMenu = (path: string, anchor: HTMLButtonElement) => {
    const rect = anchor.getBoundingClientRect();
    setChatMenu({ path, anchor, position: { x: rect.left, y: rect.bottom + 4 } });
  };

  const openLinkedChat = (conversationId: string) => {
    setChatMenu(null);
    const state = useAppStore.getState();
    state.requestConversationSwitch(conversationId);
    useAppStore.setState({ settingsReturnPlugins: null });
    state.toggleSettings();
  };

  const canOpenSelectedHostWindow = selectedHost.kind !== "local" && typeof desktop()?.connections?.open === "function";
  const openSelectedHostWindow = async () => {
    const opener = desktop()?.connections?.open;
    if (!opener || openingHostWindow) return;
    setOpeningHostWindow(true);
    setHostActionError("");
    try {
      await opener(selectedHost.id);
    } catch (reason) {
      setHostActionError(describeError(reason));
    } finally {
      setOpeningHostWindow(false);
    }
  };

  return <>
    {selectedHost.kind !== "local" && (
      <div className="settings-host-scope-banner" role="status" data-testid="worktrees-remote-host-banner" data-settings-host={hostId}>
        <span className="settings-host-scope-banner-copy">
          <span className="settings-host-scope-dot" aria-hidden="true" />
          <span>
            {locale === "en-US"
              ? `Managing worktrees on remote host: ${selectedHost.displayName}`
              : `正在管理远程主机工作树：${selectedHost.displayName}`}
          </span>
        </span>
        {hostMismatch && canOpenSelectedHostWindow && (
          <button type="button" className="settings-action-button" disabled={openingHostWindow} onClick={() => void openSelectedHostWindow()}>
            {locale === "en-US" ? `Open ${selectedHost.displayName}` : `打开 ${selectedHost.displayName} 窗口`}
          </button>
        )}
        {hostMismatch && (
          <button type="button" className="settings-action-button" onClick={() => selectHost(windowHost.id)}>
            {locale === "en-US" ? `Switch to ${windowHost.displayName}` : `切换到${windowHost.kind === "local" ? "本地" : windowHost.displayName}`}
          </button>
        )}
      </div>
    )}
    {hostActionError && <p className="settings-worktrees-error" role="alert">{hostActionError}</p>}
    {error && (
      <>
        <p className="settings-worktrees-error" role="alert">{error}</p>
        {!preferences && (
          <div className="settings-worktrees-error-actions">
            <button type="button" className="settings-action-button" disabled={loading} onClick={() => setRevision(value => value + 1)}>
              {t("重试")}
            </button>
            {hostMismatch && (
              <button type="button" className="settings-action-button" onClick={() => selectHost(windowHost.id)}>
                {locale === "en-US" ? `Switch to ${windowHost.displayName}` : `切换到${windowHost.kind === "local" ? "本地" : windowHost.displayName}`}
              </button>
            )}
          </div>
        )}
      </>
    )}
    <div className="settings-worktrees-content" data-settings-host={hostId}>
      <section className="settings-group"><h3 className="settings-group-title">{formatMessage({ id: "settings.worktrees.preferences.title", defaultMessage: "Creation and cleanup" })}</h3><div className="settings-card">
        <div className="settings-row settings-row-compact" id="worktree-creation-preference" data-settings-search-entry="worktree-creation-preference" tabIndex={-1}>
          <div className="settings-row-copy">
            <div className="settings-row-title">{formatMessage({ id: "worktreePreference.creationLabel", defaultMessage: "Create worktrees for edits" })}</div>
            <div className="settings-row-description">{formatMessage({ id: "worktreePreference.creationDefaultHelp", defaultMessage: "Codex can create a worktree as needed to keep its edits separate from yours." }).replaceAll("Codex", "MiniCode")}</div>
          </div>
          <SelectMenu
            ariaLabel={formatMessage({ id: "worktreePreference.creationLabel", defaultMessage: "Create worktrees for edits" })}
            className="settings-select settings-worktrees-creation-select"
            align="end"
            disabled={!preferences || busy}
            value={preferences?.default_creation_preference ?? "ask"}
            onValueChange={value => {
              const preference = value as CreationPreference;
              if (!preferences || preference === preferences.default_creation_preference) return;
              void save({ default_creation_preference: preference });
            }}
          >
            {CREATION_PREFERENCE_ORDER.map(value => <option key={value} value={value}>{formatMessage({ id: `worktreePreference.${value}`, defaultMessage: creationPreferenceDefaultMessages[value] })}</option>)}
          </SelectMenu>
        </div>
        {visibleRepositories.length > 0 && <div className="settings-worktrees-repository-rules">
          <button type="button" className="settings-row settings-row-compact settings-worktrees-repository-toggle" aria-expanded={repositoriesExpanded} aria-controls={repositoryListId} onClick={() => setRepositoriesExpanded(value => !value)}>
            <span className="settings-row-title">{savedRepositoryCount ? t("仓库规则 · 已保存 {count} 项", { count: savedRepositoryCount }) : t("仓库规则")}</span>{repositoriesExpanded ? <ChevronDown size={16} /> : <ChevronRight size={16} />}
          </button>
          {repositoriesExpanded && <div id={repositoryListId}>{visibleRepositories.map(row => {
            const name = repositoryName(row), duplicate = duplicateNames.has(name), label = duplicate ? row.repository.root : name;
            return <div key={row.repository.common_dir} className="settings-row settings-row-compact settings-worktrees-repository-row"><div className="settings-row-copy"><div className="settings-row-title" title={row.repository.root}>{name}</div>{duplicate && <div className="settings-row-description">{row.repository.root}</div>}</div>
              <div className="settings-worktrees-repository-actions">{row.preference !== null && <button type="button" className="settings-action-button" disabled={busy} aria-label={t("将 {repository} 重置为默认值", { repository: label })} onClick={() => void saveRepository(row, null)}>{t("重置")}</button>}
                <SelectMenu ariaLabel={t("{repository} 的工作树偏好", { repository: label })} className="settings-select settings-worktrees-creation-select" align="end" disabled={busy} value={row.preference ?? "inherit"} onValueChange={value => { const preference = value === "inherit" ? null : value as CreationPreference; if (preference !== row.preference) void saveRepository(row, preference); }}>
                  <option value="inherit">{formatMessage({ id: "worktreePreference.inherit", defaultMessage: "Use default" })}</option>{CREATION_PREFERENCE_ORDER.map(value => <option key={value} value={value}>{formatMessage({ id: `worktreePreference.${value}`, defaultMessage: creationPreferenceDefaultMessages[value] })}</option>)}
                </SelectMenu></div></div>;
          })}</div>}
        </div>}
        <div className="settings-row settings-row-compact"><div className="settings-row-copy"><div className="settings-row-title">{t("工作树根目录")}</div><div className="settings-row-description">{t("留空以使用默认位置")}</div></div><input className="settings-git-prefix" aria-label={t("工作树根目录")} disabled={!preferences || busy} placeholder={preferences?.default_worktree_root} value={root ?? preferences?.worktree_root ?? ""} onChange={event => setRoot(event.target.value)} onBlur={commitRoot} onKeyDown={event => { if (event.key === "Enter" && !isImeComposingEvent(event)) { event.preventDefault(); commitRoot(); } }} /></div>
        <div className="settings-row settings-row-compact"><div className="settings-row-copy"><div className="settings-row-title">{formatMessage({ id: "settings.worktrees.upstreamRefresh.label" })}</div><div className="settings-row-description">{formatMessage({ id: "settings.worktrees.fetch.help" })}</div></div><button type="button" className="settings-toggle" role="switch" aria-label={formatMessage({ id: "settings.worktrees.upstreamRefresh.label" })} disabled={!preferences || busy} aria-checked={preferences?.upstream_refresh_mode === "best-effort"} data-active={preferences?.upstream_refresh_mode === "best-effort"} onClick={() => { void save({ upstream_refresh_mode: preferences!.upstream_refresh_mode === "best-effort" ? "never" : "best-effort" }); }}><span /></button></div>
        <div className="settings-row settings-row-compact"><div className="settings-row-copy"><div className="settings-row-title">{formatMessage({ id: "settings.worktrees.autoCleanup.label", defaultMessage: "Automatically delete old worktrees" })}</div><div className="settings-row-description"><span className="settings-worktrees-snapshot-copy">{formatMessage({ id: "settings.worktrees.autoCleanup.snapshot", defaultMessage: "Saves a recovery snapshot first" })}<Tip inline interactive preventDismissOnClick content={formatMessage({ id: "settings.worktrees.autoCleanup.snapshotLimits" })}><button type="button" className="settings-worktrees-snapshot-info" aria-label={formatMessage({ id: "settings.worktrees.autoCleanup.snapshotInfoLabel", defaultMessage: "About recovery snapshots" })}><Info size={15} aria-hidden="true" /></button></Tip></span></div></div><button type="button" className="settings-toggle" role="switch" aria-label={formatMessage({ id: "settings.worktrees.autoCleanup.label", defaultMessage: "Automatically delete old worktrees" })} disabled={!preferences || busy} aria-checked={autoCleanupEnabled} data-active={autoCleanupEnabled} aria-haspopup={autoCleanupEnabled ? "dialog" : undefined} aria-expanded={autoCleanupEnabled ? confirmingAutoCleanupDisable : undefined} onClick={() => { void toggleAutoCleanup(); }}><span /></button></div>
        <div className="settings-row settings-row-compact"><div className="settings-row-copy"><div className="settings-row-title">{t("保留的工作树数量")}</div><div className="settings-row-description">
          {locale === "en-US"
            ? "Worktrees linked to a live chat count toward this limit, but MiniCode keeps them. Above the limit, MiniCode removes the oldest worktrees it can safely archive."
            : "关联到现有聊天的工作树会计入此上限，但 MiniCode 会保留它们。超过上限时，MiniCode 会移除可以安全归档的最旧工作树。"}
        </div></div><input type="number" min={1} step={1} inputMode="numeric" aria-label={t("保留的工作树数量")} disabled={!preferences || busy || !preferences.auto_cleanup_enabled} value={count ?? preferences?.keep_count ?? ""} onChange={event => setCount(event.target.value)} onBlur={commitKeepCount} onKeyDown={event => { if (event.key === "Enter" && !isImeComposingEvent(event)) { event.preventDefault(); commitKeepCount(); } }} /></div>
        <div className="settings-row settings-row-compact"><div className="settings-row-copy"><div className="settings-row-title">{formatMessage({ id: "settings.worktrees.delete.askBeforeDeleting", defaultMessage: "Ask before deleting worktrees" })}</div><div className="settings-row-description">{formatMessage({ id: "settings.worktrees.delete.askBeforeDeleting.help", defaultMessage: "Applies to worktrees you delete yourself" })}</div></div><button type="button" className="settings-toggle" role="switch" aria-label={formatMessage({ id: "settings.worktrees.delete.askBeforeDeleting", defaultMessage: "Ask before deleting worktrees" })} disabled={!preferences || busy} aria-checked={preferences?.confirm_before_delete ?? true} data-active={preferences?.confirm_before_delete ?? true} onClick={() => void save({ confirm_before_delete: !preferences!.confirm_before_delete })}><span /></button></div>
      </div></section>
      <section id="worktree-inventory" className="settings-group"><div className="settings-section-heading settings-section-heading-row"><h3 className="settings-group-title" data-worktree-inventory-heading="true" tabIndex={-1}>{locale === "en-US" ? "Managed worktrees" : "托管的工作树"}</h3>
        <button type="button" className="settings-icon-button settings-refresh-button settings-worktrees-refresh" aria-label={t("刷新")} title={t("刷新")} aria-busy={loading} disabled={loading || busy} onClick={() => setRevision(value => value + 1)}>
          {loading ? <span className="settings-refresh-spinner"><SettingsSourceIcon icon="spinner" size={12} /></span> : <SettingsSourceIcon icon="refresh" />}
        </button>
      </div>
        {!preferences && !error && <p className="settings-page-note" role="status">{formatMessage({ id: "settings.worktrees.loading.body", defaultMessage: "Fetching worktree details…" })}</p>}
        {isEmpty && <div className="settings-card settings-worktrees-empty-card"><div className="settings-row settings-row-compact settings-worktrees-empty"><p className="settings-section-description">{formatMessage({ id: "settings.worktrees.empty.title" })}</p></div></div>}
        {!isEmpty && treeGroups.length > 0 && <div className="settings-worktrees-groups">{treeGroups.map(group => {
          const expanded = !collapsedRepoGroups.has(group.key);
          const groupContentId = `${inventorySectionId}-${group.key}`;
          return <div key={group.key} className="settings-card settings-worktrees-group-card">
            <button type="button" className="settings-row settings-row-compact settings-worktrees-group-header" aria-expanded={expanded} aria-controls={groupContentId} onClick={() => setCollapsedRepoGroups(prev => {
              const next = new Set(prev);
              if (next.has(group.key)) next.delete(group.key);
              else next.add(group.key);
              return next;
            })}>
              <span className="settings-worktrees-group-title" dir={group.repoRoot ? "ltr" : undefined} title={group.repoRoot ?? undefined}>{group.displayLabel}</span>
              <span className="settings-worktrees-group-meta">
                <span className="settings-worktrees-group-count">{t("{count} 个工作树", { count: group.trees.length })}</span>
                {expanded ? <ChevronDown size={15} aria-hidden="true" /> : <ChevronRight size={15} aria-hidden="true" />}
              </span>
            </button>
            {expanded && <div id={groupContentId} className="settings-worktrees-group-list">
              {group.trees.map((tree, index) => {
                const pinned = Boolean(tree.pinned || tree.protection_reason === "pinned");
                const dirty = isWorktreeDirty(tree);
                const dirtySummary = dirty ? formatDirtyWorktreeSummary(tree, locale) : null;
                const pinnedHint = pinned ? formatMessage({ id: "settings.worktrees.row.manualDeletionPinned" }) : undefined;
                const reasonCode = tree.prune_reason || tree.last_cleanup_reason || tree.protection_reason || "";
                const protectedHint = !tree.can_remove || Boolean(tree.prune_reason || tree.last_cleanup_reason)
                  ? protectionReasonMessage(reasonCode, pinned, t, formatMessage, locale)
                  : undefined;
                const deleteTooltip = protectedHint
                  ?? (dirty
                    ? (locale === "en-US" ? "Delete worktree (uncommitted changes)" : "删除工作树（有未提交更改）")
                    : (preferences?.confirm_before_delete !== false ? t("删除工作树") : t("删除")));
                const pinnedHintId = `${inventorySectionId}-pin-${index}-${tree.path}`;
                const linkedChats = tree.conversation_ids.map(id => {
                  const chat = conversationMap.get(id);
                  return {
                    id,
                    title: chat ? (chat.title.trim() || t("未命名对话")) : id,
                    isPinned: Boolean(chat?.pinned),
                  };
                });
                const primaryChat = linkedChats.find(chat => chat.isPinned) ?? linkedChats[0] ?? null;
                const extraChats = primaryChat ? linkedChats.filter(chat => chat.id !== primaryChat.id) : [];
                const menuOpen = active && chatMenu?.path === tree.path && extraChats.length > 0;
                const isProtected = !tree.can_remove;
                return <div
                  key={tree.path}
                  role="group"
                  aria-label={tree.path}
                  data-worktree-row="true"
                  data-worktree-path={tree.path}
                  tabIndex={-1}
                  className="settings-row settings-row-compact settings-worktrees-row"
                >
                  <div className="settings-row-copy settings-worktrees-row-copy">
                    <div className="settings-worktrees-row-primary">
                      {primaryChat ? <>
                        <button
                          type="button"
                          className="settings-worktrees-chat-link"
                          aria-describedby={pinnedHint ? pinnedHintId : undefined}
                          title={t("打开聊天")}
                          onClick={() => openLinkedChat(primaryChat.id)}
                        >
                          <span className="settings-worktrees-chat-link-label" title={primaryChat.title}>{primaryChat.title}</span>
                        </button>
                        {extraChats.length > 0 && <div className="settings-worktrees-more-chats">
                          <button
                            type="button"
                            className="settings-worktrees-more-button"
                            aria-label={t("另有 {count} 个聊天", { count: extraChats.length })}
                            title={t("另有 {count} 个聊天", { count: extraChats.length })}
                            aria-haspopup="menu"
                            aria-expanded={menuOpen}
                            aria-controls={menuOpen ? chatMenuId : undefined}
                            onClick={event => {
                              if (menuOpen) setChatMenu(null);
                              else openChatMenu(tree.path, event.currentTarget);
                            }}
                            onKeyDown={event => {
                              if (isImeComposingEvent(event) || event.repeat) return;
                              if (event.key === "ArrowDown" || event.key === "ArrowUp") {
                                event.preventDefault();
                                event.stopPropagation();
                                openChatMenu(tree.path, event.currentTarget);
                              } else if (event.key === "Enter" || event.key === " ") {
                                event.preventDefault();
                                event.stopPropagation();
                                if (menuOpen) setChatMenu(null);
                                else openChatMenu(tree.path, event.currentTarget);
                              }
                            }}
                          >
                            <span>{t("另有 {count} 个聊天", { count: extraChats.length })}</span>
                            <ChevronDown size={13} aria-hidden="true" />
                          </button>
                          {menuOpen && chatMenu && <ContextMenu
                            id={chatMenuId}
                            ariaLabel={t("已知聊天")}
                            className="settings-worktrees-chat-menu"
                            anchor={chatMenu.anchor}
                            returnFocusTo={chatMenu.anchor}
                            position={chatMenu.position}
                            side="bottom"
                            align="start"
                            focusFirst
                            items={extraChats.map(chat => ({
                              id: chat.id,
                              label: chat.title,
                              shortcut: chat.isPinned ? t("已置顶") : undefined,
                              onClick: () => openLinkedChat(chat.id),
                            }))}
                            onClose={() => setChatMenu(null)}
                          />}
                        </div>}
                      </> : <span className="settings-worktrees-branch-label" aria-describedby={pinnedHint ? pinnedHintId : undefined}>
                        {tree.branch || pathBasename(tree.path)}
                      </span>}
                    </div>
                    <div className="settings-row-description settings-worktrees-path-line">
                      <span className="settings-worktrees-path" dir="ltr" title={tree.path}>{tree.path}</span>
                      {dirtySummary && (
                        <span
                          className="settings-worktrees-dirty-badge"
                          data-worktree-dirty="true"
                          title={dirtySummary.detail}
                        >
                          {dirtySummary.badge}
                        </span>
                      )}
                      {reasonCode && reasonCode !== "pinned" && protectedHint && (
                        <span
                          className="settings-worktrees-dirty-badge"
                          data-worktree-prune-reason={reasonCode}
                          title={protectedHint}
                        >
                          {protectionReasonBadgeLabel(reasonCode, locale)}
                        </span>
                      )}
                      {pinnedHint && <>
                        <span className="settings-worktrees-pin-indicator" aria-hidden="true" title={pinnedHint}>
                          <Pin size={13} />
                        </span>
                        <span className="sr-only" id={pinnedHintId}>{pinnedHint}</span>
                      </>}
                    </div>
                  </div>
                  <div className="settings-worktrees-row-actions">
                    <Tip content={hostMismatch ? (locale === "en-US" ? `Open a ${selectedHost.displayName} window to start a chat in this worktree` : `请在 ${selectedHost.displayName} 窗口中打开此工作树的聊天`) : t("在此工作树中新建聊天")}>
                      <button
                        type="button"
                        className="settings-icon-button"
                        aria-label={t("在此工作树中新建聊天")}
                        disabled={busy || hostMismatch}
                        onClick={() => {
                          if (hostMismatch) return;
                          const state = useAppStore.getState();
                          state.startConversationDraft({ bindWorkspace: true, workspaceRoot: tree.path, appMode: "cowork" });
                        }}
                      >
                        <SquarePen size={15} aria-hidden="true" />
                      </button>
                    </Tip>
                    <Tip interactive={isProtected} content={deleteTooltip}>
                      <button
                        type="button"
                        className="settings-icon-button settings-worktrees-delete-button"
                        aria-label={t("删除")}
                        title={isProtected ? protectedHint : undefined}
                        disabled={busy}
                        aria-disabled={!busy && isProtected ? true : undefined}
                        aria-haspopup={preferences?.confirm_before_delete !== false ? "dialog" : undefined}
                        onClick={event => {
                          if (busy || isProtected) return;
                          void remove(tree, event.currentTarget);
                        }}
                      >
                        <Trash2 size={15} aria-hidden="true" />
                      </button>
                    </Tip>
                  </div>
                </div>;
              })}
            </div>}
          </div>;
        })}</div>}
      </section>
    </div>
  </>;
}
