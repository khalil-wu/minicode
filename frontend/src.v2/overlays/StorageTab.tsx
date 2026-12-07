import { useEffect, useId, useMemo, useRef, useState } from "react";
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
import { useFocusTrap } from "../hooks/useFocusTrap";
import { Check, LoaderCircle, X } from "../lib/icons";
import { dismissToast, pushToast, ToastLoadingIndicator } from "./ToastContainer";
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

export function StorageTab({ active = true }: { active?: boolean }) {
  const { t, locale } = useI18n();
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
  const [reviewOpen, setReviewOpen] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [reviewLoading, setReviewLoading] = useState(false);
  const [reviewError, setReviewError] = useState("");
  const reviewRequest = useRef<AbortController | null>(null);
  const reviewButtonRef = useRef<HTMLButtonElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const [days, setDays] = useState(90);
  const [archivedOnly, setArchivedOnly] = useState(true);
  const [review, setReview] = useState<Review | null>(null);
  const [selected, setSelected] = useState(new Set<string>());
  const [visible, setVisible] = useState(50);
  const [busy, setBusy] = useState(false);
  const [hostActionError, setHostActionError] = useState("");
  const [openingHostWindow, setOpeningHostWindow] = useState(false);
  const hostIdRef = useRef(hostId);
  hostIdRef.current = hostId;
  const usageEpochRef = useRef(0);
  const reviewRef = useFocusTrap(reviewOpen && active, reviewButtonRef);
  const totalLabelId = useId();
  const reviewTitleId = useId();
  const reviewWarningId = useId();
  const chats = useMemo(() => review ? filterReview(review, days, archivedOnly) : [], [review, days, archivedOnly]);
  useEffect(() => {
    if (reviewOpen && active) cancelRef.current!.focus({ preventScroll: true });
  }, [reviewOpen, active, confirming]);
  const categoryLabels = { chats: t("聊天"), archived: t("已归档聊天"), subagents: t("子智能体"), unclassified: t("未分类聊天"), worktrees: t("工作树"), visualizations: t("可视化内容"), other: t("其他") };
  const usageCategories = Array.isArray(usage?.categories) ? usage.categories : [];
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
  const remoteCleanupUpdateHint = locale === "en-US"
    ? `Safe chat cleanup on ${selectedHost.displayName} requires updating the remote MiniCode server${usage?.min_required_version ? ` to ${usage.min_required_version}+` : ""}${usage?.app_server_version ? ` (current: ${usage.app_server_version})` : ""}.`
    : `在 ${selectedHost.displayName} 上执行安全清理前，需要将远端 MiniCode 服务升级${usage?.min_required_version ? `至 ${usage.min_required_version} 或更高版本` : "至最新版本"}${usage?.app_server_version ? `（当前版本：${usage.app_server_version}）` : ""}。`;
  useEffect(() => {
    usageEpochRef.current += 1;
    usageRequest.current?.abort();
    usageRequest.current = null;
    reviewRequest.current?.abort();
    reviewRequest.current = null;
    setUsage(null);
    setError("");
    setHostActionError("");
    setReviewOpen(false);
    setConfirming(false);
    setReview(null);
    setReviewLoading(false);
    setReviewError("");
    setSelected(new Set());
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
    setReviewOpen(false); setConfirming(false); setReview(null); setReviewLoading(false); setReviewError("");
    return () => reviewRequest.current?.abort();
  }, [active, sessionId]);
  const openReview = async () => {
    if (hostMismatch || !sessionId) return;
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
      setReview(next); setDays(90); setArchivedOnly(true); setVisible(50);
      setSelected(new Set(filterReview(next, 90, true).map(chat => chat.id)));
      setConfirming(false); setReviewOpen(true);
    } catch (reason) {
      if (!controller.signal.aborted) setReviewError(String(reason));
    } finally {
      if (!controller.signal.aborted) setReviewLoading(false);
      if (reviewRequest.current === controller) reviewRequest.current = null;
    }
  };
  const changeReviewFilter = (nextDays: number, nextArchivedOnly: boolean) => {
    setDays(nextDays); setArchivedOnly(nextArchivedOnly); setVisible(50);
    setSelected(new Set(filterReview(review!, nextDays, nextArchivedOnly).map(chat => chat.id)));
  };
  const removeSelected = async () => {
    const targets = chats.filter(chat => selected.has(chat.id));
    const targetIds = targets.map(chat => chat.id);
    setBusy(true);
    setReviewOpen(false);
    const pendingToast = pushToast(t("正在删除聊天…"), "info", 0, undefined, { loading: true, dismissible: false });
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
        ? t("已删除：{deleted}。已变化并跳过：{skipped}。未完成：{failed}。已释放聊天存储空间：{size}。", {
            deleted,
            skipped,
            failed,
            size: bytes(reduction, locale),
          })
        : t("已删除：{deleted}。已变化并跳过：{skipped}。未完成：{failed}。", { deleted, skipped, failed });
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
  const dismissReview = () => {
    if (busy) return;
    if (confirming) setConfirming(false); else setReviewOpen(false);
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
  const hostWindowOnlyHint = locale === "en-US"
    ? `Open a window connected to ${selectedHost.displayName} to browse folders or delete chats on that host.`
    : `请在连接到 ${selectedHost.displayName} 的窗口中浏览文件夹或清理旧聊天。`;
  return <>
    <div className="settings-storage-page" data-settings-host={hostId}>
    {selectedHost.kind !== "local" && (
      <div className="settings-host-scope-banner" role="status" data-testid="storage-remote-host-banner">
        <span className="settings-host-scope-banner-copy">
          <span className="settings-host-scope-dot" aria-hidden="true" />
          <span>
            {locale === "en-US"
              ? `Viewing storage on remote host: ${selectedHost.displayName}`
              : `正在查看远程主机存储空间：${selectedHost.displayName}`}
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
    {hostActionError && <p className="settings-storage-error" role="alert">{hostActionError}</p>}
    <section className="settings-group settings-storage-overview">
      <div className="settings-section-heading">
        <h3 className="settings-group-title">{selectedHost.kind === "local" ? (locale === "en-US" ? "This device" : "此设备") : selectedHost.displayName}</h3>
        <p className="settings-section-description">{selectedHost.kind === "local" ? (locale === "en-US" ? "Manage chats and worktrees stored on this computer" : "管理存储在此电脑上的聊天和工作树") : (locale === "en-US" ? `Manage chats and worktrees stored on ${selectedHost.displayName}.` : `管理保存在 ${selectedHost.displayName} 上的聊天和工作树。`)}</p>
      </div>
      <div className="settings-storage-device-content">
        <div className="settings-card">
          <div className="settings-row"><div className="settings-row-copy"><div className="settings-row-title">{t("管理工作树")}</div><div className="settings-row-description">{t("查看工作副本，并选择保留多少个旧工作树。")}</div></div><button type="button" className="settings-action-button" onClick={() => useAppStore.getState().setSettingsTab("worktrees")}>{t("管理")}</button></div>
          <div className="settings-row"><div className="settings-row-copy"><div className="settings-row-title">{t("已归档的聊天")}</div><div className="settings-row-description">{t("恢复或删除单个已归档聊天。")}</div></div><button type="button" className="settings-action-button" onClick={() => useAppStore.getState().setSettingsTab("archived")}>{t("管理")}</button></div>
        </div>
        <div className="settings-storage-measurement">
          <div className="settings-storage-cleanup"><div className="settings-card">
            <div className="settings-row">
              <div className="settings-row-copy">
                <div className="settings-row-title">{t("清理旧聊天")}</div>
                <div className="settings-row-description">
                  {remoteCleanupRequiresUpdate
                    ? <span data-testid="storage-remote-cleanup-version-gate" role="status">{remoteCleanupUpdateHint}</span>
                    : hostMismatch
                      ? hostWindowOnlyHint
                      : t("永久删除前，先查看聊天及其子智能体。")}
                </div>
              </div>
              {hostMismatch && canOpenSelectedHostWindow && (
                <button type="button" className="settings-action-button" disabled={openingHostWindow} onClick={() => void openSelectedHostWindow()}>
                  {locale === "en-US" ? `Open ${selectedHost.displayName}` : `打开 ${selectedHost.displayName} 窗口`}
                </button>
              )}
              <button ref={reviewButtonRef} type="button" className="settings-action-button" disabled={hostMismatch || remoteCleanupRequiresUpdate || !sessionId || !usage || measuring || Boolean(error) || reviewLoading || busy} title={remoteCleanupRequiresUpdate ? remoteCleanupUpdateHint : hostMismatch ? hostWindowOnlyHint : undefined} aria-busy={reviewLoading} onClick={() => { void openReview(); }}>{reviewLoading && <LoaderCircle size={14} className="animate-spin" aria-hidden="true" />}{t("查看")}</button>
            </div>
          </div>{reviewError && <p role="alert">{reviewError}</p>}</div>
          <div className="settings-storage-breakdown">
            <div className="settings-storage-summary">
              <p id={totalLabelId} className="settings-storage-total">
                {usage ? t("MiniCode 占用 {label}", { label: bytes(usage.total_bytes, locale) }) : t("MiniCode 存储空间")}
                {scanIncomplete && (
                  <span
                    data-testid="storage-incomplete-badge"
                    title={usage?.incomplete_reasons?.join("; ") || (locale === "en-US" ? "Some folders could not be fully scanned." : "部分目录未能完整扫描，显示结果为已统计部分。")}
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
                    {locale === "en-US" ? "Incomplete" : "扫描不完整"}
                  </span>
                )}
              </p>
              <button type="button" className="settings-action-button" disabled={measuring} aria-busy={measuring} onClick={() => setRevision(value => value + 1)}>{measuring && <ToastLoadingIndicator size={14} />}{measuring ? t("正在计算存储空间…") : t("刷新")}</button>
            </div>
            {!usage && measuring && <div className="settings-storage-chart settings-storage-chart-loading" role="progressbar" aria-label={t("正在计算存储空间…")} />}
            {error && <p className="settings-storage-error" role="alert">{error}</p>}
            {usage && categories && chatCategories && <>
              <div className="settings-storage-chart" role="img" aria-labelledby={totalLabelId}>{categories.map(category => <div key={category.name} className="settings-storage-segment" data-category={category.name} style={{ width: `${usage.total_bytes > 0 ? category.bytes / usage.total_bytes * 100 : 0}%` }} />)}</div>
              <ul className="settings-storage-legend">{categories.map(category => <li key={category.name}><span className="settings-storage-category"><span className="settings-storage-dot" data-category={category.name} aria-hidden="true" />{category.name === "chats" ? t("聊天存储空间") : categoryLabels[category.name]}{(category.incomplete || ("partial" in category && category.partial)) ? <small style={{ marginLeft: 5, color: "var(--state-warning)" }}>({locale === "en-US" ? "Incomplete" : "不完整"})</small> : null}</span><span className="settings-storage-category-bytes">{bytes(category.bytes, locale)}</span></li>)}</ul>
              <details className="settings-storage-details"><summary>{t("聊天存储占用明细")}</summary><dl>{chatCategories.filter(category => category.name !== "unclassified" || category.bytes > 0).map(category => <div key={category.name}><dt>{categoryLabels[category.name]}</dt><dd>{bytes(category.bytes, locale)}</dd></div>)}</dl></details>
              <section className="settings-storage-folders"><h3 className="settings-storage-folder-heading">{t("各文件夹的存储用量")}</h3><div className="settings-card">
                {usage.workspace_root && (
                  <div className="settings-row"><div className="settings-row-copy"><div className="settings-row-title">{t("工作空间文件夹")}</div><div className="settings-row-description settings-storage-path">{usage.workspace_root}</div></div>
                    <div className="settings-storage-folder-control"><span className="settings-storage-folder-size">{bytes(typeof usage.workspace_bytes === "number" ? usage.workspace_bytes : Math.max(0, usage.total_bytes - usage.root_bytes), locale)}</span><button type="button" className="settings-action-button" disabled={hostMismatch} title={hostMismatch ? hostWindowOnlyHint : undefined} aria-label={t("浏览存储文件夹 {path}", { path: usage.workspace_root })} onClick={() => { if (hostMismatch) return; void openManagedSettingsTarget({ kind: "workspace", workspaceRoot: usage.workspace_root! })?.catch(reason => pushToast(reason instanceof Error ? reason.message : String(reason), "error")); }}>{t("浏览存储文件夹")}</button></div></div>
                )}
                <div className="settings-row"><div className="settings-row-copy"><div className="settings-row-title">{t("应用数据文件夹")}</div><div className="settings-row-description settings-storage-path">{usage.path}</div></div>
                  <div className="settings-storage-folder-control"><span className="settings-storage-folder-size">{bytes(usage.root_bytes, locale)}</span><button type="button" className="settings-action-button" disabled={hostMismatch} title={hostMismatch ? hostWindowOnlyHint : undefined} aria-label={t("浏览存储文件夹 {path}", { path: usage.path })} onClick={() => { if (hostMismatch) return; void openManagedSettingsTarget({ kind: "data" })?.catch(reason => pushToast(reason instanceof Error ? reason.message : String(reason), "error")); }}>{t("浏览存储文件夹")}</button></div></div>
              </div></section>
            </>}
          </div>
        </div>
      </div>
    </section>
    </div>
    {reviewOpen && active && createPortal(<div className="settings-storage-review-backdrop" onClick={dismissReview}><div ref={reviewRef} role="dialog" aria-modal="true" tabIndex={-1} className="settings-storage-review" aria-labelledby={reviewTitleId} aria-describedby={reviewWarningId} onClick={event => event.stopPropagation()} onKeyDown={event => { if (event.key === "Escape" && !event.defaultPrevented) { event.preventDefault(); event.stopPropagation(); dismissReview(); } }}>
      {confirming ? <form onSubmit={event => { event.preventDefault(); if (!busy && selected.size > 0) void removeSelected(); }}>
        <header><h2 id={reviewTitleId}>{t("删除选中的聊天？")}</h2></header>
        <div className="settings-storage-review-section"><p id={reviewWarningId} className="settings-section-description">{t("这将永久删除 {count} 个聊天及其子智能体，无法撤销。", { count: selected.size })}</p></div>
        <footer className="settings-storage-review-section settings-storage-review-actions"><button ref={cancelRef} type="button" className="settings-action-button" disabled={busy} onClick={() => setConfirming(false)}>{t("取消")}</button><button type="submit" className="settings-action-button" data-danger="true" disabled={busy}>{t("删除")}</button></footer>
      </form> : <form onSubmit={event => { event.preventDefault(); if (!busy && selected.size > 0) setConfirming(true); }}>
        <header><h2 id={reviewTitleId}>{t("查看旧聊天")}</h2><p id={reviewWarningId}>{t("大小包含子智能体。删除聊天及其子智能体将永久生效。")}</p></header>
        <div className="settings-storage-review-section settings-storage-review-filters-section"><div className="settings-card settings-storage-review-filters">
          <div className="settings-row"><span>{t("最后更新")}</span><SelectMenu className="settings-select" ariaLabel={t("最后更新")} value={String(days)} onValueChange={value => changeReviewFilter(Number(value), archivedOnly)} disabled={busy}>{[30, 90, 180, 365].map(day => <option key={day} value={day}>{t("超过 {days} 天", { days: day })}</option>)}</SelectMenu></div>
          <div className="settings-row"><span>{t("包含")}</span><SelectMenu className="settings-select" ariaLabel={t("包含")} value={String(archivedOnly)} onValueChange={value => changeReviewFilter(days, value === "true")} disabled={busy}><option value="true">{t("已归档聊天")}</option><option value="false">{t("所有聊天")}</option></SelectMenu></div>
        </div></div>
        <div className="settings-storage-review-section settings-storage-review-results">
          {chats.length === 0 ? <p className="settings-storage-review-empty">{t("没有符合筛选条件的聊天。")}</p> : <div className="settings-card">{chats.slice(0, visible).map(chat => <label key={chat.id} className="settings-row settings-storage-review-chat"><span className="settings-storage-review-chat-title">{chat.title}</span><span className="settings-storage-review-chat-control"><span className="settings-storage-review-size">{bytes(chat.bytes, locale)}</span><span className="settings-storage-review-checkbox"><input type="checkbox" disabled={busy} checked={selected.has(chat.id)} aria-label={chat.title} onChange={() => setSelected(current => { const next = new Set(current); next.has(chat.id) ? next.delete(chat.id) : next.add(chat.id); return next; })} /><Check size={12} aria-hidden="true" /></span></span></label>)}</div>}
          {visible < chats.length && <button type="button" className="settings-action-button" onClick={() => setVisible(value => value + 50)}>{t("显示更多聊天")}</button>}
        </div>
        <footer className="settings-storage-review-section"><p aria-live="polite">{t("已选聊天：{count} · 子智能体：{subagents}", { count: selected.size, subagents: chats.filter(chat => selected.has(chat.id)).reduce((sum, chat) => sum + chat.subagent_count, 0) })}</p><div className="settings-storage-review-actions"><button ref={cancelRef} type="button" className="settings-action-button" disabled={busy} onClick={() => setReviewOpen(false)}>{t("取消")}</button><button type="submit" className="settings-action-button" data-danger="true" disabled={busy || selected.size === 0}>{t("删除所选")}</button></div></footer>
      </form>}
      {!confirming && <button type="button" className="settings-storage-review-close" aria-label={t("关闭")} disabled={busy} onClick={() => setReviewOpen(false)}><X size={12} aria-hidden="true" /></button>}
    </div></div>, document.body)}
  </>;
}
