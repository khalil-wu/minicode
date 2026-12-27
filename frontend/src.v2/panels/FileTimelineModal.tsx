import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Clock3, GitCompare, RotateCcw, X } from "../lib/icons";
import { formatBytes } from "../lib/format-bytes";
import { useEscapeKey, useFocusTrap } from "../hooks/useFocusTrap";
import { useWorkbenchFocusGuard } from "../hooks/useWorkbenchFocusGuard";
import { apiBase, authHeaders, errorMessageFromResponseText, fetchWithTimeout } from "../protocol/api";
import { appendWorkspaceOwner, workspaceRequestPath, type WorkspaceRequestOwner } from "../protocol/workspace-owner";
import { useI18n } from "../i18n";

export interface TimelineSnapshotSummary {
  id: string;
  timestamp: string;
  size_bytes: number;
  sha256: string;
  source: string;
}

export function FileTimelineModal({
  filePath,
  workingDirectory,
  owner,
  readOnly,
  onCompareWithCurrent,
  onRestoreSnapshot,
  onClose,
}: {
  filePath: string;
  workingDirectory: string;
  owner?: WorkspaceRequestOwner;
  readOnly: boolean;
  onCompareWithCurrent: (snapshotContent: string, label: string) => void;
  onRestoreSnapshot: (snapshotContent: string) => void;
  onClose: () => void;
}) {
  const { t: tr } = useI18n();
  const [snapshots, setSnapshots] = useState<TimelineSnapshotSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [previewContent, setPreviewContent] = useState<string | null>(null);
  const [contentLoading, setContentLoading] = useState(false);
  const contentControllerRef = useRef<AbortController | null>(null);
  const contentReqSeqRef = useRef(0);
  const dialogRef = useFocusTrap(true);
  useWorkbenchFocusGuard(true);
  useEscapeKey(onClose, true, dialogRef);

  const relPath = workspaceRequestPath(filePath, workingDirectory);

  useEffect(() => {
    const controller = new AbortController();
    contentControllerRef.current?.abort();
    contentControllerRef.current = null;
    contentReqSeqRef.current += 1;
    setLoading(true);
    setContentLoading(false);
    setError("");
    setSnapshots([]);
    setSelectedId(null);
    setPreviewContent(null);

    const url = new URL("/api/workspace/timeline", apiBase());
    url.searchParams.set("workspace_root", workingDirectory);
    url.searchParams.set("path", relPath);
    appendWorkspaceOwner(url, owner);

    void fetchWithTimeout(url, { signal: controller.signal, headers: authHeaders() })
      .then(async (response) => {
        if (!response.ok) {
          throw new Error(errorMessageFromResponseText(await response.text(), response.statusText));
        }
        return response.json() as Promise<{ available?: boolean; snapshots?: TimelineSnapshotSummary[] }>;
      })
      .then((payload) => {
        if (controller.signal.aborted) return;
        const list = Array.isArray(payload.snapshots) ? payload.snapshots : [];
        setSnapshots(list);
      })
      .catch((reason) => {
        if (controller.signal.aborted) return;
        setError(reason instanceof Error ? reason.message : String(reason));
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });

    return () => {
      controller.abort();
      contentControllerRef.current?.abort();
      contentControllerRef.current = null;
      contentReqSeqRef.current += 1;
    };
  }, [workingDirectory, relPath, owner?.session_id, owner?.conversation_id]);

  const loadSnapshotContent = (id: string) => {
    contentControllerRef.current?.abort();
    const controller = new AbortController();
    contentControllerRef.current = controller;
    const reqSeq = ++contentReqSeqRef.current;

    setSelectedId(id);
    setPreviewContent(null);
    setContentLoading(true);
    setError("");

    const url = new URL("/api/workspace/timeline/content", apiBase());
    url.searchParams.set("workspace_root", workingDirectory);
    url.searchParams.set("path", relPath);
    url.searchParams.set("snapshot_id", id);
    appendWorkspaceOwner(url, owner);

    void fetchWithTimeout(url, { signal: controller.signal, headers: authHeaders() })
      .then(async (response) => {
        if (!response.ok) {
          throw new Error(errorMessageFromResponseText(await response.text(), response.statusText));
        }
        return response.json() as Promise<{ content?: string }>;
      })
      .then((payload) => {
        if (controller.signal.aborted || contentReqSeqRef.current !== reqSeq) return;
        setPreviewContent(typeof payload.content === "string" ? payload.content : "");
      })
      .catch((reason) => {
        if (controller.signal.aborted || contentReqSeqRef.current !== reqSeq) return;
        setError(reason instanceof Error ? reason.message : String(reason));
        setPreviewContent(null);
      })
      .finally(() => {
        if (contentControllerRef.current === controller) {
          contentControllerRef.current = null;
        }
        if (!controller.signal.aborted && contentReqSeqRef.current === reqSeq) {
          setContentLoading(false);
        }
      });
  };

  const selectedSnapshot = snapshots.find((item) => item.id === selectedId) ?? null;
  const actionsDisabled = contentLoading || previewContent === null;
  const formatLabel = (item: TimelineSnapshotSummary) => {
    const timeText = Number.isNaN(Date.parse(item.timestamp))
      ? item.timestamp
      : new Date(item.timestamp).toLocaleString();
    const srcLabel = item.source === "before_save" ? tr("保存前") : tr("保存");
    return `${timeText} (${srcLabel})`;
  };

  return createPortal(
    <div
      role="presentation"
      className="mc-editor-portal-scope"
      onClick={onClose}
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          onClose();
        }
      }}
      style={{
        position: "fixed",
        inset: 0,
        zIndex: "var(--z-modal)",
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        background: "var(--backdrop-subtle, rgba(0, 0, 0, 0.36))",
        padding: 16,
      }}
    >
      <div
        ref={dialogRef}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-label={tr("本地时间线")}
        onClick={(event) => event.stopPropagation()}
        style={{
          width: "min(760px, 100%)",
          maxHeight: "80vh",
          display: "flex",
          flexDirection: "column",
          background: "var(--mc-code-widget-bg, var(--surface-page))",
          border: "1px solid var(--mc-code-border-strong, var(--border-subtle))",
          borderRadius: "var(--mc-code-radius-overlay, 8px)",
          overflow: "hidden",
          boxShadow: "0 12px 32px rgba(0, 0, 0, 0.28)",
          fontSize: "var(--text-xs)",
          outline: "none",
        }}
      >
        <div
          className="flex items-center justify-between px-3 py-2 border-b"
          style={{ borderColor: "var(--border-subtle)", background: "var(--surface-soft)" }}
        >
          <span className="inline-flex items-center gap-1.5 font-medium" style={{ color: "var(--text-primary)" }}>
            <Clock3 size={14} />
            <span>{tr("本地保存历史")}</span>
            <code style={{ color: "var(--text-muted)", fontSize: "var(--text-xxs)" }}>{relPath}</code>
          </span>
          <button
            type="button"
            className="mc-icon-button mc-icon-button-compact"
            aria-label={tr("关闭")}
            onClick={onClose}
          >
            <X size={14} />
          </button>
        </div>

        <div className="flex-1 min-h-0 grid grid-cols-5" style={{ minHeight: 300 }}>
          <div
            className="col-span-2 border-r overflow-auto p-2 flex flex-col gap-1"
            style={{ borderColor: "var(--border-subtle)" }}
          >
            {loading ? (
              <div className="p-2" style={{ color: "var(--text-muted)" }}>{tr("正在加载时间线...")}</div>
            ) : snapshots.length === 0 ? (
              <div className="p-2" style={{ color: "var(--text-muted)" }}>{tr("暂无本地保存快照")}</div>
            ) : (
              snapshots.map((item) => {
                const active = item.id === selectedId;
                return (
                  <button
                    key={item.id}
                    type="button"
                    className="btn-ghost text-left px-2 py-1.5 rounded-[6px] flex flex-col gap-0.5 cursor-pointer"
                    style={{
                      background: active ? "var(--surface-active)" : "transparent",
                      color: active ? "var(--text-primary)" : "var(--text-secondary)",
                    }}
                    onClick={() => loadSnapshotContent(item.id)}
                  >
                    <span className="font-medium truncate">{formatLabel(item)}</span>
                    <span style={{ color: "var(--text-muted)", fontSize: "var(--text-xxs)" }}>
                      {formatBytes(item.size_bytes)} · {item.sha256.slice(0, 8)}
                    </span>
                  </button>
                );
              })
            )}
          </div>

          <div className="col-span-3 flex flex-col min-h-0 overflow-hidden">
            {error && <div role="alert" className="p-2" style={{ color: "var(--state-danger)" }}>{error}</div>}
            {selectedSnapshot && !actionsDisabled ? (
              <>
                <div
                  className="flex items-center justify-end gap-2 px-3 py-1.5 border-b"
                  style={{ borderColor: "var(--border-subtle)", background: "var(--surface-soft)" }}
                >
                  <button
                    type="button"
                    disabled={actionsDisabled}
                    className="inline-flex items-center gap-1 px-2 py-0.5 border rounded-[4px] cursor-pointer"
                    style={{ borderColor: "var(--border-subtle)", background: "var(--surface-raised)", color: "var(--text-primary)" }}
                    onClick={() => {
                      if (contentLoading || previewContent === null) return;
                      onCompareWithCurrent(previewContent, formatLabel(selectedSnapshot));
                    }}
                  >
                    <GitCompare size={12} />
                    {tr("与当前内容对比")}
                  </button>
                  {!readOnly && (
                    <button
                      type="button"
                      disabled={actionsDisabled}
                      className="inline-flex items-center gap-1 px-2 py-0.5 border rounded-[4px] cursor-pointer"
                      style={{ borderColor: "var(--border-subtle)", background: "var(--accent-primary)", color: "var(--accent-contrast, #fff)" }}
                      onClick={() => {
                        if (contentLoading || previewContent === null) return;
                        onRestoreSnapshot(previewContent);
                      }}
                    >
                      <RotateCcw size={12} />
                      {tr("恢复到此快照")}
                    </button>
                  )}
                </div>
                <pre
                  className="flex-1 min-h-0 overflow-auto p-3 m-0"
                  style={{
                    fontFamily: "var(--font-mono)",
                    fontSize: "var(--text-xxs)",
                    whiteSpace: "pre-wrap",
                    wordBreak: "break-word",
                    color: "var(--text-primary)",
                  }}
                >
                  {previewContent}
                </pre>
              </>
            ) : (
              <div className="p-3" style={{ color: "var(--text-muted)" }}>
                {contentLoading ? tr("正在加载时间线...") : snapshots.length ? formatLabel(snapshots[0]) : ""}
              </div>
            )}
          </div>
        </div>
      </div>
    </div>,
    document.body,
  );
}
