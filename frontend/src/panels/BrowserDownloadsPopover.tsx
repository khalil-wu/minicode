import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Copy, Download, FolderOpen, Pause, Play, Trash2, X } from "../lib/icons";
import { useI18n } from "../i18n";
import { desktop, type BrowserDownload, type BrowserDownloadAction } from "../desktop/runtime";
import { pushToast } from "../overlays/ToastContainer";
import { hasActiveFocusTrap, isImeComposingEvent } from "../hooks/useFocusTrap";

function formatSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function formatRemaining(ms?: number | null, isEn = false): string {
  if (!ms || !Number.isFinite(ms) || ms <= 0) return "";
  const secs = Math.ceil(ms / 1000);
  if (secs < 60) return isEn ? `${secs}s left` : `剩余 ${secs} 秒`;
  const mins = Math.ceil(secs / 60);
  return isEn ? `${mins}m left` : `剩余 ${mins} 分钟`;
}

const isActiveState = (state: string) => state === "progressing" || state === "paused";

export function BrowserDownloadsControl({ onPopoverChange, fallbackFocus }: {
  onPopoverChange?: (open: boolean) => void;
  fallbackFocus?: React.RefObject<HTMLButtonElement>;
}) {
  const { locale } = useI18n();
  const isEn = locale === "en-US";
  const [downloads, setDownloads] = useState<BrowserDownload[]>([]);
  const [open, setOpen] = useState(false);
  const [peek, setPeek] = useState<BrowserDownload | null>(null);
  const peekHoveredRef = useRef(false);
  const peekTimerRef = useRef<number | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);

  const clearPeekTimer = useCallback(() => {
    if (peekTimerRef.current !== null) {
      window.clearTimeout(peekTimerRef.current);
      peekTimerRef.current = null;
    }
  }, []);

  const schedulePeekDismiss = useCallback(() => {
    clearPeekTimer();
    peekTimerRef.current = window.setTimeout(() => {
      if (!peekHoveredRef.current) setPeek(null);
    }, 4500);
  }, [clearPeekTimer]);

  useEffect(() => {
    const api = desktop()?.embeddedBrowser;
    if (!api) return;
    let alive = true;
    let changed = false;
    void api.downloads?.().then((list) => {
      if (alive && !changed && Array.isArray(list)) setDownloads(list);
    }).catch(() => {});
    const unsubList = api.onDownloadsChanged?.((records) => {
      if (alive && Array.isArray(records)) { changed = true; setDownloads(records); }
    });
    const unsubPeek = api.onDownloadPeek?.((record) => {
      if (!alive || !record) return;
      setPeek(record);
      schedulePeekDismiss();
    });
    return () => {
      alive = false;
      clearPeekTimer();
      unsubList?.();
      unsubPeek?.();
    };
  }, [clearPeekTimer, schedulePeekDismiss]);

  const closePopover = useCallback(() => {
    setOpen(false);
    const target = downloads.length || peek ? triggerRef.current : fallbackFocus?.current;
    target?.focus({ preventScroll: true });
  }, [downloads.length, fallbackFocus, peek]);

  useEffect(() => {
    onPopoverChange?.(open);
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      if (rootRef.current && !rootRef.current.contains(event.target as Node)) {
        setOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || isImeComposingEvent(event) || hasActiveFocusTrap()) return;
      const target = event.target instanceof Node ? event.target : null;
      const active = document.activeElement instanceof Node ? document.activeElement : null;
      const inPopover = Boolean((target && rootRef.current?.contains(target)) || (active && rootRef.current?.contains(active)));
      const lostFocus = !active || active === document.body || active === document.documentElement;
      if (!inPopover && !lostFocus) return;
      event.preventDefault();
      event.stopPropagation();
      closePopover();
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [closePopover, onPopoverChange, open]);

  const runAction = useCallback(async (action: BrowserDownloadAction, id?: string) => {
    const api = desktop()?.embeddedBrowser;
    if (!api?.downloadAction) return;
    try {
      await api.downloadAction({ action, ...(id ? { id } : {}) });
      if (action === "copyUrl" || action === "copy-url") {
        pushToast(isEn ? "Download URL copied" : "已复制下载链接", "success");
      } else if (action === "copyPath" || action === "copy-path") {
        pushToast(isEn ? "File path copied" : "已复制文件路径", "success");
      }
    } catch (reason) {
      pushToast(reason instanceof Error ? reason.message : String(reason), "error");
    }
  }, [isEn]);

  const { activeItems, completedItems, aggregateProgress, unacknowledgedCount } = useMemo(() => {
    const active: BrowserDownload[] = [];
    const completed: BrowserDownload[] = [];
    let receivedSum = 0;
    let totalSum = 0;
    let unread = 0;
    for (const item of downloads) {
      if (item.unacknowledged) unread += 1;
      if (isActiveState(item.state)) {
        active.push(item);
        receivedSum += Math.max(0, item.receivedBytes || 0);
        totalSum += Math.max(0, item.totalBytes || 0);
      } else {
        completed.push(item);
      }
    }
    const ratio = totalSum > 0 ? Math.min(1, receivedSum / totalSum) : active.length > 0 ? 0.25 : 0;
    return { activeItems: active, completedItems: completed, aggregateProgress: ratio, unacknowledgedCount: unread };
  }, [downloads]);

  const togglePopover = () => {
    const next = !open;
    setOpen(next);
    if (next) {
      setPeek(null);
      if (unacknowledgedCount > 0) {
        void runAction("acknowledge");
      }
    }
  };

  // Codex 49173 aK61.q and XnST.P: retain the trigger for an open popover
  // or completion notice even after the last record has been removed.
  if (!open && !peek && !downloads.length) return null;

  const radius = 8;
  const circumference = 2 * Math.PI * radius;
  const dashOffset = circumference * (1 - aggregateProgress);

  return (
    <div ref={rootRef} className="mc-browser-downloads-anchor" style={{ position: "relative", display: "inline-flex" }}>
      <button
        ref={triggerRef}
        type="button"
        className="mc-browser-downloads-trigger"
        aria-label={isEn ? "Downloads" : "下载"}
        title={isEn ? "Downloads" : "下载"}
        aria-haspopup="dialog"
        aria-expanded={open}
        data-browser-downloads-trigger="true"
        data-active-downloads={activeItems.length}
        data-unread-downloads={unacknowledgedCount}
        onClick={togglePopover}
      >
        <span className="mc-browser-downloads-ring-wrap">
          {activeItems.length > 0 && (
            <svg className="mc-browser-downloads-ring" width="22" height="22" viewBox="0 0 22 22" aria-hidden="true">
              <circle cx="11" cy="11" r={radius} fill="none" stroke="var(--border-subtle)" strokeWidth="2" />
              <circle
                cx="11"
                cy="11"
                r={radius}
                fill="none"
                stroke="var(--accent-primary)"
                strokeWidth="2"
                strokeDasharray={circumference}
                strokeDashoffset={dashOffset}
                transform="rotate(-90 11 11)"
              />
            </svg>
          )}
          <Download size={15} aria-hidden="true" />
        </span>
        {unacknowledgedCount > 0 && (
          <span className="mc-browser-downloads-badge" aria-label={isEn ? `${unacknowledgedCount} completed downloads` : `${unacknowledgedCount} 项新完成下载`}>
            {unacknowledgedCount}
          </span>
        )}
      </button>

      {peek && !open && (
        <div
          className="mc-browser-download-peek"
          role="status"
          data-browser-download-peek="true"
          onMouseEnter={() => { peekHoveredRef.current = true; clearPeekTimer(); }}
          onMouseLeave={() => { peekHoveredRef.current = false; schedulePeekDismiss(); }}
        >
          <div className="mc-browser-download-peek-copy">
            <strong>{peek.filename}</strong>
            <span>
              {peek.state === "completed"
                ? (isEn ? "Download completed" : "下载已完成")
                : peek.state === "cancelled"
                  ? (isEn ? "Download cancelled" : "下载已取消")
                  : (isEn ? "Download interrupted" : "下载中断")}
            </span>
          </div>
          <div className="mc-browser-download-peek-actions">
            {peek.state === "completed" && peek.fileExists && (
              <button type="button" onClick={() => { void runAction("open", peek.id); setPeek(null); }}>
                {isEn ? "Open" : "打开"}
              </button>
            )}
            {peek.state === "completed" && (
              <button type="button" aria-label={isEn ? "Show in folder" : "在文件夹中显示"} onClick={() => { void runAction("reveal", peek.id); setPeek(null); }}>
                <FolderOpen size={13} />
              </button>
            )}
            <button type="button" aria-label={isEn ? "Dismiss" : "关闭"} onClick={() => setPeek(null)}>
              <X size={13} />
            </button>
          </div>
        </div>
      )}

      {open && (
        <section
          className="mc-browser-downloads-popover"
          role="dialog"
          aria-label={isEn ? "Browser downloads" : "浏览器下载"}
          data-browser-downloads-popover="true"
        >
          <header className="mc-browser-downloads-header">
            <strong>{isEn ? "Downloads" : "下载"}</strong>
            <div className="mc-browser-downloads-header-actions">
              <button type="button" aria-label={isEn ? "Open downloads folder" : "打开下载文件夹"} onClick={() => void runAction("openFolder")}>
                <FolderOpen size={14} />
              </button>
              {completedItems.length > 0 && (
                <button type="button" onClick={() => void runAction("clear")}>
                  {isEn ? "Clear completed" : "清空已完成"}
                </button>
              )}
              <button type="button" aria-label={isEn ? "Close downloads" : "关闭下载列表"} onClick={closePopover}>
                <X size={14} />
              </button>
            </div>
          </header>

          {downloads.length === 0 ? (
            <div className="mc-browser-downloads-empty">{isEn ? "No downloads yet." : "暂无下载记录。"}</div>
          ) : (
            <div className="mc-browser-downloads-body">
              {activeItems.length > 0 && (
                <div className="mc-browser-downloads-group" data-downloads-group="active">
                  <div className="mc-browser-downloads-group-title">{isEn ? "In progress" : "进行中"}</div>
                  {activeItems.map((item) => {
                    const pct = item.totalBytes > 0 ? Math.min(100, Math.round((item.receivedBytes / item.totalBytes) * 100)) : 0;
                    const speed = item.speedBytesPerSec ? `${formatSize(item.speedBytesPerSec)}/s` : "";
                    const eta = formatRemaining(item.remainingMs, isEn);
                    return (
                      <div key={item.id} className="mc-browser-download-row" data-download-id={item.id} data-download-state={item.state}>
                        <div className="mc-browser-download-meta">
                          <strong title={item.filename}>{item.filename}</strong>
                          <small>
                            {[
                              item.totalBytes > 0 ? `${formatSize(item.receivedBytes)} / ${formatSize(item.totalBytes)} (${pct}%)` : formatSize(item.receivedBytes),
                              item.state === "paused" ? (isEn ? "Paused" : "已暂停") : speed,
                              eta,
                            ].filter(Boolean).join(" · ")}
                          </small>
                          <div className="mc-browser-download-bar" role="progressbar" aria-valuenow={pct} aria-valuemin={0} aria-valuemax={100}>
                            <div style={{ width: `${pct}%` }} />
                          </div>
                        </div>
                        <div className="mc-browser-download-actions">
                          {item.canPause && item.state !== "paused" && (
                            <button type="button" aria-label={isEn ? `Pause ${item.filename}` : `暂停 ${item.filename}`} onClick={() => void runAction("pause", item.id)}>
                              <Pause size={13} />
                            </button>
                          )}
                          {(item.canResume || item.state === "paused") && (
                            <button type="button" aria-label={isEn ? `Resume ${item.filename}` : `恢复 ${item.filename}`} onClick={() => void runAction("resume", item.id)}>
                              <Play size={13} />
                            </button>
                          )}
                          {item.canCancel && (
                            <button type="button" aria-label={isEn ? `Cancel ${item.filename}` : `取消 ${item.filename}`} onClick={() => void runAction("cancel", item.id)}>
                              <X size={13} />
                            </button>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}

              {completedItems.length > 0 && (
                <div className="mc-browser-downloads-group" data-downloads-group="completed">
                  <div className="mc-browser-downloads-group-title">{isEn ? "Completed" : "已完成"}</div>
                  {completedItems.map((item) => (
                    <div key={item.id} className="mc-browser-download-row" data-download-id={item.id} data-download-state={item.state}>
                      <div className="mc-browser-download-meta">
                        <strong title={item.filename}>{item.filename}</strong>
                        <small>
                          {item.state === "completed"
                            ? (item.fileExists ? formatSize(item.totalBytes || item.receivedBytes) : (isEn ? "File moved or deleted" : "文件已移动或删除"))
                            : item.state === "cancelled"
                              ? (isEn ? "Cancelled" : "已取消")
                              : (isEn ? "Interrupted" : "已中断")}
                        </small>
                      </div>
                      <div className="mc-browser-download-actions">
                        {item.state === "completed" && item.fileExists && (
                          <button type="button" onClick={() => void runAction("open", item.id)}>
                            {isEn ? "Open" : "打开"}
                          </button>
                        )}
                        {item.state === "completed" && (
                          <button type="button" aria-label={isEn ? `Show ${item.filename} in folder` : `在文件夹中显示 ${item.filename}`} onClick={() => void runAction("reveal", item.id)}>
                            <FolderOpen size={13} />
                          </button>
                        )}
                        <button type="button" aria-label={isEn ? `Copy link for ${item.filename}` : `复制 ${item.filename} 链接`} onClick={() => void runAction("copyUrl", item.id)}>
                          <Copy size={13} />
                        </button>
                        <button type="button" aria-label={isEn ? `Remove ${item.filename}` : `移除 ${item.filename}`} onClick={() => void runAction("remove", item.id)}>
                          <Trash2 size={13} />
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
        </section>
      )}
    </div>
  );
}
