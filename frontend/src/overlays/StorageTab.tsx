import { type ReactNode, type RefObject, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useI18n } from "../i18n";
import { useAppStore } from "../stores";
import { apiBase, authHeaders, errorMessageFromResponseText, fetchWithTimeout } from "../protocol/api";
import { currentSettingsHost, settingsRequest } from "../protocol/settings-host";
import { useSettingsHost } from "../hooks/useSettingsHost";
import { commandResultSucceeded, sendClientCommandAwaitResult, LONG_COMMAND_RESULT_TIMEOUT_MS } from "../protocol/ws-outbox";
import { getWebSocket } from "../hooks/useWebSocket";
import { SelectMenu } from "../components/SelectMenu";
import { desktop, isDesktop, openManagedSettingsTarget } from "../desktop/runtime";
import { isImeComposingEvent, useFocusTrap } from "../hooks/useFocusTrap";
import { useWorkbenchFocusGuard } from "../hooks/useWorkbenchFocusGuard";
import { CheckmarkBold } from "../lib/icons";
import { ResourceRawCloseIcon } from "../lib/conversation-resource-icons";
import { dismissToast, pushToast, ToastLoadingIndicator } from "./ToastContainer";
import { STORAGE_SETTINGS, translateSettingsOptionDescription, translateSettingsOptionTitle } from "./settings-search";
import "./StorageTab.css";

type CategoryName = "chats" | "archived" | "subagents" | "unclassified" | "worktrees" | "visualizations" | "other";
type UsageCategory = { name: CategoryName; bytes: number; incomplete?: boolean; partial?: boolean };
type Usage = {
  path: string;
  root_bytes: number;
  total_bytes: number;
  workspace_root?: string | null;
  workspace_bytes?: number;
  incomplete?: boolean;
  partial?: boolean;
  incomplete_reasons?: string[];
  cleanup_supported?: boolean;
  min_required_version?: string;
  app_server_version?: string;
  categories: UsageCategory[];
};
type ReviewChat = { id: string; title: string; updated_at: string; archived: boolean; subagent_count: number; bytes: number; snapshot: Record<string, unknown> };
type Review = { cutoff: string; days: number; archived_only: boolean; chats: ReviewChat[]; inventory: ReviewChat[] };
const categoryOrder: CategoryName[] = ["chats", "subagents", "archived", "unclassified", "worktrees", "visualizations", "other"];
const isChatCategory = (name: CategoryName) => name !== "worktrees" && name !== "visualizations" && name !== "other";
const bytes = (value: number, locale: string) => {
  if (value < 1024) return new Intl.NumberFormat(locale, { style: "unit", unit: "byte", unitDisplay: "long" }).format(value);
  const units = ["kilobyte", "megabyte", "gigabyte", "terabyte"];
  let size = value / 1024, index = 0;
  for (; size >= 1024 && index < units.length - 1; index += 1) size /= 1024;
  return new Intl.NumberFormat(locale, { style: "unit", unit: units[index], unitDisplay: "short", maximumFractionDigits: 1 }).format(size);
};
const filterReview = (review: Review, days: number, archivedOnly: boolean) => {
  const cutoff = Date.now() - days * 86_400_000;
  return review.inventory.filter(chat => (!archivedOnly || chat.archived) && new Date(chat.updated_at).getTime() < cutoff);
};
type CleanupMeasurement = { bytes: number; agent_ids?: string[] };
async function measureCleanupBytes(
  sessionId: string | undefined,
  conversationIds: string[],
  agentIds?: string[],
): Promise<{ bytes: number; agentIds?: string[] } | null> {
  if (!sessionId || conversationIds.length === 0) return null;
  try {
    const response = await fetchWithTimeout(new URL("/api/settings/storage/measure", apiBase()), {
      method: "POST",
      headers: authHeaders({ "Content-Type": "application/json" }),
      body: JSON.stringify({
        session_id: sessionId,
        conversation_ids: conversationIds,
        ...(agentIds !== undefined ? { agent_ids: agentIds } : {}),
      }),
    });
    if (!response.ok) return null;
    const payload = await response.json() as Partial<CleanupMeasurement>;
    if (typeof payload.bytes !== "number" || !Number.isFinite(payload.bytes)) return null;
    return {
      bytes: payload.bytes,
      agentIds: Array.isArray(payload.agent_ids) ? payload.agent_ids.filter((id): id is string => typeof id === "string") : agentIds,
    };
  } catch {
    return null;
  }
}

// Codex 26.1218.51550: webview/assets/async/516752.a883d7a4a1.js (settings.storage.*): the search entry receives focus,
// while its control is labelled and described by the visible row copy.
function StorageActionRow({ entry, description, control }: {
  entry: (typeof STORAGE_SETTINGS)[keyof typeof STORAGE_SETTINGS];
  description?: ReactNode;
  control: (props: { "aria-labelledby": string; "aria-describedby": string }) => ReactNode;
}) {
  const language = useI18n();
  const id = useId();
  return <div className="settings-row" id={entry.settingId} data-settings-search-entry={entry.settingId} tabIndex={-1}>
    <div className="settings-row-copy">
      <div className="settings-row-title" id={`${id}-label`}>{translateSettingsOptionTitle(entry, language)}</div>
      <div className="settings-row-description" id={`${id}-description`}>{description ?? translateSettingsOptionDescription(entry, language)}</div>
    </div>
    <div className="settings-row-control">{control({ "aria-labelledby": `${id}-label`, "aria-describedby": `${id}-description` })}</div>
  </div>;
}

export function StorageTab({ active = true }: { active?: boolean }) {
  const { t, locale, formatMessage } = useI18n();
  const { hostId, selectedHost, selectHost } = useSettingsHost(active);
  const windowHost = currentSettingsHost();
  const hostMismatch = hostId !== windowHost.id;
  const connected = useAppStore(state => state.isConnected);
  const sessionId = connected ? getWebSocket()?.sessionId : undefined;
  const [usage, setUsage] = useState<Usage | null>(null);
  const [measuring, setMeasuring] = useState(true);
  const [error, setError] = useState("");
  const [revision, setRevision] = useState(0);
  const usageRequest = useRef<AbortController | null>(null);
  const [reviewLoading, setReviewLoading] = useState(false);
  const [reviewError, setReviewError] = useState("");
  const reviewRequest = useRef<AbortController | null>(null);
  const reviewButtonRef = useRef<HTMLButtonElement>(null);
  const [review, setReview] = useState<Review | null>(null);
  const [busy, setBusy] = useState(false);
  const [hostActionError, setHostActionError] = useState("");
  const [openingHostWindow, setOpeningHostWindow] = useState(false);
  const hostIdRef = useRef(hostId);
  hostIdRef.current = hostId;
  const usageEpochRef = useRef(0);
  const totalLabelId = useId();
  const categoryLabels = {
    chats: t("聊天"), subagents: t("子智能体"), visualizations: t("可视化内容"), other: t("其他"),
    archived: formatMessage({ id: "settings.storage.category.archived" }),
    unclassified: formatMessage({ id: "settings.storage.category.unclassified" }),
    worktrees: formatMessage({ id: "settings.storage.category.worktrees" }),
  };
  const refreshLabel = formatMessage({ id: "settings.storage.refresh" });
  const updatingLabel = formatMessage({ id: "settings.storage.updating" });
  const usageCategories = Array.isArray(usage?.categories) ? usage.categories : [];
  // tysq.el requires completed threads, subagents and archived categories. A
  // failed refresh can still leave the last complete measurement available.
  const chatUsageReady = Boolean(usage && !usage.incomplete && !usage.partial
    && ["chats", "subagents", "archived"].every(name =>
      usageCategories.some(category => category.name === name && !category.partial && !category.incomplete)));
  const reviewDisabled = hostMismatch || !sessionId || !chatUsageReady || measuring || reviewLoading || busy;
  const chatCategories = usage ? usageCategories.filter(({ name }) => isChatCategory(name))
    .sort((left, right) => categoryOrder.indexOf(left.name) - categoryOrder.indexOf(right.name)) : undefined;
  const categories = usage && [
    {
      name: "chats" as const,
      bytes: chatCategories!.reduce((sum, category) => sum + category.bytes, 0),
      incomplete: chatCategories!.some(category => Boolean(category.incomplete || category.partial)),
    },
    ...usageCategories.filter(({ name }) => !isChatCategory(name))
      .sort((left, right) => categoryOrder.indexOf(left.name) - categoryOrder.indexOf(right.name)),
  ];
  const scanIncomplete = Boolean(
    usage?.incomplete
    || usage?.partial
    || usageCategories.some((category) => Boolean(category.incomplete || category.partial)),
  );
  const remoteCleanupRequiresUpdate = selectedHost.kind !== "local" && usage?.cleanup_supported === false;
  const remoteCleanupUpdateHint = usage?.min_required_version && usage?.app_server_version
    ? t("在 {host} 上执行安全清理前，需要将远端 MiniCode 服务升级至 {version} 或更高版本（当前版本：{current}）。", { host: selectedHost.displayName, version: usage.min_required_version, current: usage.app_server_version })
    : usage?.app_server_version
      ? t("在 {host} 上执行安全清理前，需要将远端 MiniCode 服务升级至最新版本（当前版本：{current}）。", { host: selectedHost.displayName, current: usage.app_server_version })
      : usage?.min_required_version
        ? t("在 {host} 上执行安全清理前，需要将远端 MiniCode 服务升级至 {version} 或更高版本。", { host: selectedHost.displayName, version: usage.min_required_version })
        : t("在 {host} 上执行安全清理前，需要将远端 MiniCode 服务升级至最新版本。", { host: selectedHost.displayName });
  useEffect(() => {
    usageEpochRef.current += 1;
    usageRequest.current?.abort();
    usageRequest.current = null;
    reviewRequest.current?.abort();
    reviewRequest.current = null;
    setUsage(null);
    setError("");
    setHostActionError("");
    setReview(null);
    setReviewLoading(false);
    setReviewError("");
    setBusy(false);
  }, [hostId]);
  useEffect(() => {
    if (!active) {
      usageRequest.current?.abort();
      setMeasuring(false);
      return;
    }
    const capturedHostId = hostId;
    const epoch = ++usageEpochRef.current;
    const controller = usageRequest.current = new AbortController();
    const isCurrent = () => !controller.signal.aborted && usageEpochRef.current === epoch && hostIdRef.current === capturedHostId;
    setError("");
    setMeasuring(true);
    void settingsRequest<Usage>(capturedHostId, "read-storage", undefined, controller.signal)
      .then(next => { if (isCurrent()) setUsage(next); })
      .catch(reason => { if (isCurrent()) setError(String(reason)); })
      .finally(() => {
        if (isCurrent()) setMeasuring(false);
        if (usageRequest.current === controller) usageRequest.current = null;
      });
    return () => controller.abort();
  }, [active, revision, hostId]);
  useEffect(() => {
    setReview(null); setReviewLoading(false); setReviewError("");
    return () => reviewRequest.current?.abort();
  }, [active, sessionId]);
  const openReview = async () => {
    if (reviewDisabled || remoteCleanupRequiresUpdate) return;
    const controller = new AbortController();
    reviewRequest.current = controller;
    setReviewLoading(true); setReviewError("");
    const url = new URL("/api/settings/storage/review", apiBase());
    url.searchParams.set("session_id", sessionId!); url.searchParams.set("days", "90"); url.searchParams.set("archived_only", "true");
    try {
      const response = await fetchWithTimeout(url, { headers: authHeaders(), signal: controller.signal });
      if (!response.ok) throw new Error(errorMessageFromResponseText(await response.text(), response.statusText));
      const next = await response.json() as Review;
      if (controller.signal.aborted) return;
      setReview(next);
    } catch (reason) {
      if (!controller.signal.aborted) setReviewError(String(reason));
    } finally {
      if (!controller.signal.aborted) setReviewLoading(false);
      if (reviewRequest.current === controller) reviewRequest.current = null;
    }
  };
  const removeSelected = async (targets: ReviewChat[]) => {
    const targetIds = targets.map(chat => chat.id);
    setBusy(true);
    setReview(null);
    const pendingToast = pushToast(t("正在删除聊天"), "info", 0, undefined, { loading: true, dismissible: false });
    let settled = false;
    try {
      const beforeCleanup = await measureCleanupBytes(sessionId, targetIds);
      let deleted = 0, skipped = 0, failed = 0;
      for (const chat of targets) {
        try {
          const response = await sendClientCommandAwaitResult({ type: "conversation.delete", conversation_id: chat.id, storage_review: chat.snapshot, client_resource_cleanup: isDesktop() }, "conversation.delete", { silent: true, timeoutMs: LONG_COMMAND_RESULT_TIMEOUT_MS });
          if (response && commandResultSucceeded(response) && response.data?.deleted === true) deleted += 1;
          else if (response?.data?.reason === "storage_review_changed") skipped += 1;
          else failed += 1;
        } catch { failed += 1; }
      }
      let reduction: number | null = null;
      if (deleted > 0 && beforeCleanup !== null) {
        const afterCleanup = await measureCleanupBytes(sessionId, targetIds, beforeCleanup.agentIds);
        if (afterCleanup !== null) {
          reduction = Math.max(0, beforeCleanup.bytes - afterCleanup.bytes);
        }
      }
      const resultMessage = reduction !== null
        ? formatMessage(
            {
              id: "settings.storage.cleanup.measuredResult",
              defaultMessage: "Chats deleted: {deleted}. Changed chats skipped: {skipped}. Incomplete deletions: {failed}. Chat storage freed: {size}.",
            },
            {
              deleted,
              skipped,
              failed,
              size: bytes(reduction, locale),
            },
          )
        : formatMessage(
            {
              id: "settings.storage.cleanup.result",
              defaultMessage: "Chats deleted: {deleted}. Changed chats skipped: {skipped}. Incomplete deletions: {failed}.",
            },
            { deleted, skipped, failed },
          );
      const resultType = failed ? "error" : "success";
      if (pendingToast) {
        pushToast(resultMessage, resultType, undefined, undefined, { id: pendingToast });
      } else {
        pushToast(resultMessage, resultType);
      }
      settled = true;
    } finally {
      if (!settled) dismissToast(pendingToast);
      setBusy(false);
      setRevision(value => value + 1);
    }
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
      setHostActionError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setOpeningHostWindow(false);
    }
  };
  const hostWindowOnlyHint = t("请在连接到 {host} 的窗口中浏览文件夹或清理旧聊天。", { host: selectedHost.displayName });
  return <>
    <div className="settings-storage-page" data-settings-host={hostId}>
    {selectedHost.kind !== "local" && (
      <div className="settings-host-scope-banner" role="status" data-testid="storage-remote-host-banner">
        <span className="settings-host-scope-banner-copy">
          <span className="settings-host-scope-dot" aria-hidden="true" />
          <span>
            {t("正在查看远程主机存储空间：{host}", { host: selectedHost.displayName })}
          </span>
        </span>
        {hostMismatch && canOpenSelectedHostWindow && (
          <button type="button" className="settings-action-button" disabled={openingHostWindow} onClick={() => void openSelectedHostWindow()}>
            {t("打开 {host} 窗口", { host: selectedHost.displayName })}
          </button>
        )}
        {hostMismatch && (
          <button type="button" className="settings-action-button" onClick={() => selectHost(windowHost.id)}>
            {t("切换到{host}", { host: windowHost.kind === "local" ? t("本地") : windowHost.displayName })}
          </button>
        )}
      </div>
    )}
    {hostActionError && <p className="settings-storage-error" role="alert">{hostActionError}</p>}
    <section className="settings-group settings-storage-overview">
      <div className="settings-storage-heading">
        <h3 className="settings-group-title">{selectedHost.kind === "local" ? formatMessage({ id: "settings.storage.thisDevice" }) : selectedHost.displayName}</h3>
        <p className="settings-section-description">{selectedHost.kind === "local" ? formatMessage({ id: "settings.storage.deviceManagementDescription" }) : t("管理保存在 {host} 上的聊天和工作树。", { host: selectedHost.displayName })}</p>
      </div>
      <div className="settings-storage-device-content">
        <div className="settings-card">
          <StorageActionRow entry={STORAGE_SETTINGS.worktrees} control={props => (
            <button {...props} type="button" className="settings-action-button" onClick={() => useAppStore.getState().setSettingsTab("worktrees")}>{t("管理")}</button>
          )} />
          <StorageActionRow entry={STORAGE_SETTINGS.archivedChats} control={props => (
            <button {...props} type="button" className="settings-action-button" onClick={() => useAppStore.getState().setSettingsTab("archived")}>{t("管理")}</button>
          )} />
        </div>
        <div className="settings-storage-measurement">
          <div className="settings-card">
            <StorageActionRow entry={STORAGE_SETTINGS.cleanup}
              description={remoteCleanupRequiresUpdate
                ? <span data-testid="storage-remote-cleanup-version-gate" role="status">{remoteCleanupUpdateHint}</span>
                : hostMismatch ? hostWindowOnlyHint : undefined}
              control={props => <>
                {hostMismatch && canOpenSelectedHostWindow && (
                  <button type="button" className="settings-action-button" disabled={openingHostWindow} onClick={() => void openSelectedHostWindow()}>
                    {t("打开 {host} 窗口", { host: selectedHost.displayName })}
                  </button>
                )}
                <button {...props} ref={reviewButtonRef} type="button" className="settings-action-button"
                  disabled={reviewDisabled || remoteCleanupRequiresUpdate}
                  title={remoteCleanupRequiresUpdate ? remoteCleanupUpdateHint : hostMismatch ? hostWindowOnlyHint : undefined}
                  aria-busy={reviewLoading} onClick={() => void openReview()}>
                  {reviewLoading && <ToastLoadingIndicator size={12} />}
                  {formatMessage({ id: "settings.storage.cleanup.review" })}
                </button>
              </>} />
          </div>
          {reviewError && <p className="settings-storage-error" role="alert" title={reviewError}>
            {formatMessage({ id: "settings.storage.cleanup.loadError" })}
          </p>}
          <div className="settings-storage-breakdown">
            <div className="settings-storage-summary">
              <p id={totalLabelId} className="settings-storage-total">
                {usage ? t("MiniCode 占用 {label}", { label: bytes(usage.total_bytes, locale) }) : t("应用数据文件夹")}
                {scanIncomplete && (
                  <span
                    data-testid="storage-incomplete-badge"
                    title={usage?.incomplete_reasons?.join("; ") || t("部分目录未能完整扫描，显示结果为已统计部分。")}
                    style={{
                      marginLeft: 8,
                      padding: "1px 6px",
                      borderRadius: 99,
                      fontSize: 11,
                      fontWeight: 500,
                      background: "color-mix(in oklch, var(--state-warning, #f59e0b) 16%, var(--surface-soft))",
                      color: "var(--state-warning, #d97706)",
                    }}
                  >
                    {t("扫描不完整")}
                  </span>
                )}
              </p>
              <button type="button" className="settings-action-button" disabled={measuring} aria-busy={measuring} onClick={() => setRevision(value => value + 1)}>
                {/* ygO2.$ sizingLabels: both translations share the same grid cell and reserve the indicator slot. */}
                <span className="settings-storage-refresh-labels">
                  <span aria-hidden="true">{refreshLabel}</span>
                  <span aria-hidden="true">{updatingLabel}</span>
                  <span>{measuring && <ToastLoadingIndicator size={12} />}{measuring ? updatingLabel : refreshLabel}</span>
                </span>
              </button>
            </div>
            {!usage && measuring && <div className="settings-storage-chart settings-storage-chart-loading" role="progressbar"
              aria-label={formatMessage({ id: "settings.storage.measuring" })} />}
            {error && <p className="settings-storage-error" role="alert" title={error}>
              {formatMessage({ id: "settings.storage.loadError" })}
            </p>}
            {usage && categories && chatCategories && <>
              <div className="settings-storage-chart" role="img" aria-labelledby={totalLabelId}>{categories.map(category => <div key={category.name} className="settings-storage-segment" data-category={category.name} style={{ width: `${usage.total_bytes > 0 ? category.bytes / usage.total_bytes * 100 : 0}%` }} />)}</div>
              <ul className="settings-storage-legend">{categories.map(category => <li key={category.name}><span className="settings-storage-category"><span className="settings-storage-dot" data-category={category.name} aria-hidden="true" />{category.name === "chats" ? t("聊天存储空间") : categoryLabels[category.name]}{(category.incomplete || ("partial" in category && category.partial)) ? <small style={{ marginLeft: 5, color: "var(--state-warning)" }}>({t("不完整")})</small> : null}</span><span className="settings-storage-category-bytes">{bytes(category.bytes, locale)}</span></li>)}</ul>
              <details className="settings-storage-details"><summary>{formatMessage({ id: "settings.storage.chatStorageDetails" })}</summary><dl>{chatCategories.filter(category => category.name !== "unclassified" || category.bytes > 0).map(category => <div key={category.name}><dt>{categoryLabels[category.name]}</dt><dd>{bytes(category.bytes, locale)}</dd></div>)}</dl></details>
              <section className="settings-storage-folders"><h3 className="settings-storage-folder-heading">{t("各文件夹的存储用量")}</h3><div className="settings-card">
                {usage.workspace_root && (
                  <div className="settings-row"><div className="settings-row-copy"><div className="settings-row-title">{t("工作空间文件夹")}</div><div className="settings-row-description settings-storage-path">{usage.workspace_root}</div></div>
                    <div className="settings-storage-folder-control"><span className="settings-storage-folder-size">{bytes(typeof usage.workspace_bytes === "number" ? usage.workspace_bytes : Math.max(0, usage.total_bytes - usage.root_bytes), locale)}</span><button type="button" className="settings-action-button" disabled={hostMismatch} title={hostMismatch ? hostWindowOnlyHint : undefined} aria-label={formatMessage({ id: "settings.storage.browseFolderLabel", defaultMessage: "Browse {path}" }, { path: usage.workspace_root })} onClick={() => { if (hostMismatch) return; void openManagedSettingsTarget({ kind: "workspace", workspaceRoot: usage.workspace_root! })?.catch(reason => pushToast(reason instanceof Error ? reason.message : String(reason), "error")); }}>{formatMessage({ id: "settings.storage.browseFolder" })}</button></div></div>
                )}
                <div className="settings-row"><div className="settings-row-copy"><div className="settings-row-title">{t("应用数据文件夹")}</div><div className="settings-row-description settings-storage-path">{usage.path}</div></div>
                  <div className="settings-storage-folder-control"><span className="settings-storage-folder-size">{bytes(usage.root_bytes, locale)}</span><button type="button" className="settings-action-button" disabled={hostMismatch} title={hostMismatch ? hostWindowOnlyHint : undefined} aria-label={formatMessage({ id: "settings.storage.browseFolderLabel", defaultMessage: "Browse {path}" }, { path: usage.path })} onClick={() => { if (hostMismatch) return; void openManagedSettingsTarget({ kind: "data" })?.catch(reason => pushToast(reason instanceof Error ? reason.message : String(reason), "error")); }}>{formatMessage({ id: "settings.storage.browseFolder" })}</button></div></div>
              </div></section>
            </>}
          </div>
        </div>
      </div>
    </section>
    </div>
    {review && active && <StorageReviewDialog review={review} trigger={reviewButtonRef}
      onClose={() => setReview(null)} onConfirm={removeSelected} />}
  </>;
}

// Codex 26.1218.51550: webview/assets/async/516752.a883d7a4a1.js (settings.storage.cleanup.*). Keep manual
// exclusions for this review, even while a filter hides those conversations.
function StorageReviewDialog({ review, trigger, onClose, onConfirm }: {
  review: Review;
  trigger: RefObject<HTMLButtonElement | null>;
  onClose: () => void;
  onConfirm: (targets: ReviewChat[]) => void;
}) {
  const { t, locale, formatMessage } = useI18n();
  const [days, setDays] = useState(90);
  const [archivedOnly, setArchivedOnly] = useState(true);
  const [excluded, setExcluded] = useState(() => new Set<string>());
  const [visible, setVisible] = useState(50);
  const [confirming, setConfirming] = useState(false);
  const submitted = useRef(false);
  const dialogRef = useFocusTrap(true, trigger);
  useWorkbenchFocusGuard(true);
  const formRef = useRef<HTMLFormElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const titleId = useId();
  const warningId = useId();
  const ageHelpId = useId();
  const includeHelpId = useId();
  const chats = useMemo(() => filterReview(review, days, archivedOnly), [review, days, archivedOnly]);
  const targets = useMemo(() => chats.filter(chat => !excluded.has(chat.id)), [chats, excluded]);
  const ageLabel = formatMessage({ id: "settings.storage.cleanup.age" });
  const includeLabel = formatMessage({ id: "settings.storage.cleanup.include" });

  // Measures the inner content at integer layout pixels (adapted from legacy fUne.lG;
  // review dialog lives in Codex 26.1218.51550 webview/assets/async/516752.a883d7a4a1.js).
  // The ring is outside the box and contributes no height.
  useLayoutEffect(() => {
    const dialog = dialogRef.current;
    const form = formRef.current;
    if (!dialog || !form || typeof ResizeObserver === "undefined") return;
    const measure = () => {
      const height = form.offsetHeight || form.scrollHeight;
      if (height && dialog.style.height !== `${height}px`) dialog.style.height = `${height}px`;
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(form);
    return () => observer.disconnect();
  }, [dialogRef]);
  useEffect(() => { cancelRef.current?.focus({ preventScroll: true }); }, [confirming]);

  const dismiss = () => {
    if (submitted.current) return;
    if (confirming) setConfirming(false); else onClose();
  };
  const setChecked = (id: string, checked: boolean) => {
    setExcluded(current => {
      const next = new Set(current);
      if (checked) next.delete(id); else next.add(id);
      return next;
    });
  };
  return createPortal(<div className="settings-storage-review-backdrop" onClick={dismiss}>
    <div ref={dialogRef} role="dialog" aria-modal="true" tabIndex={-1} className="settings-storage-review"
      aria-labelledby={titleId} aria-describedby={warningId} onClick={event => event.stopPropagation()}
      onKeyDown={event => {
        if (event.key === "Escape" && !event.defaultPrevented) {
          if (isImeComposingEvent(event)) { event.stopPropagation(); return; }
          event.preventDefault(); event.stopPropagation(); dismiss();
        }
      }}>
      <form ref={formRef} onSubmit={event => {
        event.preventDefault();
        if (submitted.current || !targets.length) return;
        if (!confirming) { setConfirming(true); return; }
        submitted.current = true;
        onConfirm(targets);
      }}>
        {confirming ? <>
          <header><h2 id={titleId}>{formatMessage({ id: "settings.storage.cleanup.confirmTitle", defaultMessage: "Delete selected chats?" })}</h2></header>
          <div className="settings-storage-review-section"><p id={warningId} className="settings-storage-review-warning">
            {formatMessage({ id: "settings.storage.cleanup.confirmBody" }, { count: targets.length })}
          </p></div>
        </> : <>
          <header>
            <h2 id={titleId}>{t("查看旧聊天")}</h2>
            <p id={warningId} className="settings-storage-review-warning">
              {formatMessage({ id: "settings.storage.cleanup.warningWithTranscriptSize" })}
            </p>
          </header>
          <div className="settings-storage-review-section settings-storage-review-filters-section">
            <div className="settings-card settings-storage-review-filters">
              <div className="settings-row settings-row-compact">
                <div className="settings-row-copy">
                  <div className="settings-row-title">{ageLabel}</div>
                  <div id={ageHelpId} className="settings-row-description">{formatMessage({ id: "settings.storage.lastUpdated.help" })}</div>
                </div>
                <div className="settings-row-control">
                  <SelectMenu className="settings-select" popoverClassName="settings-storage-review-menu" sideOffset={4}
                    ariaLabel={ageLabel} ariaDescribedBy={ageHelpId} value={String(days)}
                    onValueChange={value => { setDays(Number(value)); setVisible(50); }}>
                    {[30, 90, 180, 365].map(day => <option key={day} value={day}>
                      {formatMessage({ id: "settings.storage.cleanup.days" }, { days: day })}
                    </option>)}
                  </SelectMenu>
                </div>
              </div>
              <div className="settings-row settings-row-compact">
                <div className="settings-row-copy">
                  <div className="settings-row-title">{includeLabel}</div>
                  <div id={includeHelpId} className="settings-row-description">{formatMessage({ id: "settings.storage.include.help" })}</div>
                </div>
                <div className="settings-row-control">
                  <SelectMenu className="settings-select" popoverClassName="settings-storage-review-menu" sideOffset={4}
                    ariaLabel={includeLabel} ariaDescribedBy={includeHelpId} value={String(archivedOnly)}
                    onValueChange={value => { setArchivedOnly(value === "true"); setVisible(50); }}>
                    <option value="true">{formatMessage({ id: "settings.storage.cleanup.archived" })}</option>
                    <option value="false">{formatMessage({ id: "settings.storage.cleanup.all" })}</option>
                  </SelectMenu>
                </div>
              </div>
            </div>
          </div>
          <div className="settings-storage-review-section settings-storage-review-results">
            {chats.length === 0 ? <p className="settings-storage-review-empty">
              {formatMessage({ id: "settings.storage.cleanup.empty" })}
            </p> : <div className="settings-card">
              {chats.slice(0, visible).map(chat => {
                const title = chat.title || formatMessage({ id: "settings.storage.cleanup.untitled" });
                return <div key={chat.id} className="settings-row settings-row-compact settings-storage-review-chat">
                  <span className="settings-storage-review-chat-title">{title}</span>
                  <span className="settings-storage-review-chat-control">
                    <span className="settings-storage-review-size">{formatMessage({ id: "settings.storage.cleanup.transcriptSize" }, { size: bytes(chat.bytes, locale) })}</span>
                    <span className="settings-storage-review-checkbox">
                      <input type="checkbox" checked={!excluded.has(chat.id)} aria-label={title} onChange={event => setChecked(chat.id, event.currentTarget.checked)} />
                      {/* Codex 26.1218.51550: webview/assets/async/182679.127b0c668f.js HWHJ, checkmark-lg-bold-12 */}
                      <CheckmarkBold size={12} aria-hidden="true" />
                    </span>
                  </span>
                </div>;
              })}
            </div>}
            {visible < chats.length && <button type="button" className="settings-action-button" onClick={() => setVisible(value => value + 50)}>{t("显示更多聊天")}</button>}
          </div>
        </>}
        <footer className="settings-storage-review-section">
          {!confirming && <p aria-live="polite">{t("已选聊天：{count} · 子智能体：{subagents}", {
            count: targets.length, subagents: targets.reduce((sum, chat) => sum + chat.subagent_count, 0),
          })}</p>}
          <div className="settings-storage-review-actions">
            <button ref={cancelRef} type="button" className="settings-action-button" data-variant={confirming ? "ghost" : "outline"} onClick={dismiss}>{t("取消")}</button>
            <button type="submit" className="settings-action-button" data-danger="true" disabled={targets.length === 0}>
              {confirming ? t("删除") : formatMessage({ id: "settings.storage.cleanup.delete", defaultMessage: t("删除所选") })}
            </button>
          </div>
        </footer>
      </form>
      {!confirming && <button type="button" className="settings-storage-review-close" aria-label={formatMessage({ id: "codex.dialog.closeButton" })} onClick={dismiss}>
        <ResourceRawCloseIcon size={16} aria-hidden="true" />
      </button>}
    </div>
  </div>, document.body);
}
