import { useEffect, useMemo, useState } from "react";
import { AlertTriangle, MessageSquare, X } from "../lib/icons";
import { useI18n } from "../i18n";
import {
  mapLspReferenceType,
  type LspLocationEntry,
  type LspNavMethod,
  type LspQueryStatus,
  type LspReferenceKind,
} from "./file-viewer-extras";
import "./FileViewerLspReferences.css";

function localizedStatusNotice(status: LspQueryStatus | undefined, warning: string | undefined, isEn: boolean): string {
  if (status === "unconfigured") {
    return isEn
      ? "References may be missing because this file isn't part of a configured project."
      : "此文件未归属已配置的项目，引用结果可能不完整。";
  }
  if (status === "incomplete") {
    return isEn
      ? "The language server reported a problem. Results may be incomplete."
      : "语言服务器报告了异常，结果可能不完整。";
  }
  return warning || "";
}

export interface LspNavigationPanel {
  method: LspNavMethod;
  symbolName: string;
  loading: boolean;
  error: string;
  status?: LspQueryStatus;
  warning?: string;
  capabilities?: Record<string, unknown>;
  locations: LspLocationEntry[];
}

// Use the server's exact key. Older entries carry only the display kind.
function referenceType(entry: LspLocationEntry): string | undefined {
  if (entry.referenceType) return entry.referenceType;
  if (entry.kind === "definition") return "declaration";
  if (entry.kind === "calls") return "call";
  return entry.kind;
}

const referenceLabels: Record<LspReferenceKind, [string, string]> = {
  definition: ["定义", "Definition"],
  read: ["读取", "Read"],
  write: ["写入", "Write"],
  calls: ["调用", "Calls"],
};

export function FileViewerLspReferences({
  method,
  symbolName,
  language,
  loading,
  error,
  status,
  warning,
  capabilities,
  locations,
  onSelectLocation,
  onFixInChat,
  onClose,
}: LspNavigationPanel & {
  language: string;
  onSelectLocation: (entry: LspLocationEntry) => void;
  onFixInChat: () => void;
  onClose: () => void;
}) {
  const { locale } = useI18n();
  const isEn = locale === "en-US";
  const [filter, setFilter] = useState("");

  useEffect(() => {
    setFilter("");
  }, [method, symbolName, loading]);

  const filterLabel = (type: string): string => {
    if (!type) return isEn ? "All" : "全部";
    const kind = mapLspReferenceType(type);
    return kind ? referenceLabels[kind][isEn ? 1 : 0] : type;
  };

  const methodTitle: Record<LspNavMethod, [string, string]> = {
    definition: ["定义", "Definitions"],
    typeDefinition: ["类型定义", "Type Definitions"],
    implementation: ["实现", "Implementations"],
    references: ["引用", "References"],
  };

  const counts = useMemo(() => {
    const map = new Map<string, number>();
    for (const entry of locations) {
      const type = referenceType(entry);
      if (type) map.set(type, (map.get(type) ?? 0) + 1);
    }
    return map;
  }, [locations]);

  // Codex 154702.c7580ba5b7.js, ep: unknown types follow the configured
  // types in locale order. The empty key is reserved for the unfiltered view.
  const order = capabilities?.referenceTypeOrder;
  const visibleTabs = useMemo(() => {
    if (method !== "references" || counts.size < 2) return [];
    const keys = Array.isArray(order) ? order : [];
    const rank = (type: string) => {
      const index = keys.indexOf(type);
      return index < 0 ? keys.length : index;
    };
    return ["", ...Array.from(counts.keys()).sort((a, b) => rank(a) - rank(b) || a.localeCompare(b))];
  }, [method, counts, order]);
  const showFilterBar = visibleTabs.length > 0;
  const activeFilter = visibleTabs.includes(filter) ? filter : "";
  const filtered = useMemo(
    () => activeFilter ? locations.filter((entry) => referenceType(entry) === activeFilter) : locations,
    [locations, activeFilter],
  );

  const statusNotice = !error ? localizedStatusNotice(status, warning, isEn) : "";

  const renderSnippet = (entry: LspLocationEntry) => {
    if (entry.previewStatus === "loading") {
      return (
        <code className="mc-file-viewer-lsp-snippet" data-preview-status="loading">
          {isEn ? "Loading preview…" : "正在加载预览…"}
        </code>
      );
    }
    if (entry.previewStatus === "unavailable" || entry.preview === null) {
      return (
        <code className="mc-file-viewer-lsp-snippet" data-preview-status="unavailable">
          {isEn ? "Preview unavailable" : "预览不可用"}
        </code>
      );
    }
    const preview = entry.preview;
    if (preview && preview.highlightEnd > preview.highlightStart) {
      return (
        <code className="mc-file-viewer-lsp-snippet" data-preview-status="ready">
          {preview.text.slice(0, preview.highlightStart)}
          <mark className="mc-file-viewer-lsp-match">
            {preview.text.slice(preview.highlightStart, preview.highlightEnd)}
          </mark>
          {preview.text.slice(preview.highlightEnd)}
        </code>
      );
    }
    return (
      <code className="mc-file-viewer-lsp-snippet" data-preview-status="ready">
        {preview?.text ?? entry.snippet}
      </code>
    );
  };

  return (
    <section
      className="mc-file-viewer-lsp-panel"
      aria-label={isEn ? "Code navigation results" : "代码导航结果"}
      data-testid="file-viewer-lsp-panel"
      data-lsp-query-status={status}
      onKeyDown={(event) => {
        if (event.key === "Tab" && showFilterBar) {
          event.preventDefault();
          const idx = Math.max(0, visibleTabs.indexOf(activeFilter));
          setFilter(visibleTabs[(idx + (event.shiftKey ? -1 : 1) + visibleTabs.length) % visibleTabs.length]);
        } else if (event.key === "Escape") {
          event.stopPropagation();
          onClose();
        }
      }}
    >
      <header className="mc-file-viewer-lsp-header">
        <span className="mc-file-viewer-lsp-title">
          <strong>{isEn ? methodTitle[method][1] : methodTitle[method][0]}</strong>
          {symbolName && <code>{symbolName}</code>}
          <span className="mc-file-viewer-lsp-lang">{language}</span>
        </span>
        <button type="button" className="mc-file-viewer-lsp-close" aria-label={isEn ? "Close code navigation" : "关闭代码导航"} onClick={onClose}>
          <X size={14} aria-hidden="true" />
        </button>
      </header>

      {error && (
        <div className="mc-file-viewer-lsp-error" role="alert" data-lsp-query-status={status}>
          <AlertTriangle size={14} aria-hidden="true" />
          <span>{error}</span>
          <button
            type="button"
            className="mc-file-viewer-lsp-fix-btn"
            onClick={onFixInChat}
          >
            <MessageSquare size={12} aria-hidden="true" />
            <span>{isEn ? "Fix in chat" : "在聊天中修复"}</span>
          </button>
        </div>
      )}

      {!error && (
        <>
          {statusNotice && (
            <div className="mc-file-viewer-lsp-state" role="status" data-lsp-query-status={status}>
              <AlertTriangle size={13} aria-hidden="true" />
              <span>{statusNotice}</span>
            </div>
          )}

          {showFilterBar && (
            <div className="mc-file-viewer-lsp-filters" role="tablist" aria-label={isEn ? "Reference filter" : "引用分类筛选"}>
              {visibleTabs.map((kind) => (
                <button
                  key={kind}
                  type="button"
                  role="tab"
                  aria-selected={activeFilter === kind}
                  className="mc-file-viewer-lsp-filter-btn"
                  data-active={activeFilter === kind ? "true" : undefined}
                  onClick={() => setFilter(kind)}
                >
                  {filterLabel(kind)} ({kind ? counts.get(kind) : locations.length})
                </button>
              ))}
            </div>
          )}

          <div className="mc-file-viewer-lsp-list">
            {loading && <div className="mc-file-viewer-lsp-state" role="status">{isEn ? "Querying language server…" : "正在查询语言服务器…"}</div>}
            {!loading && filtered.length === 0 && (
              <div className="mc-file-viewer-lsp-state">
                <span>{isEn ? "No locations found." : "未找到匹配位置。"}</span>
                <button type="button" className="mc-file-viewer-lsp-fix-btn" onClick={onFixInChat}>
                  <MessageSquare size={12} aria-hidden="true" />
                  <span>{isEn ? "Fix in chat" : "在聊天中修复"}</span>
                </button>
              </div>
            )}
            {!loading && filtered.map((entry) => (
              <button
                key={entry.id}
                type="button"
                className="mc-file-viewer-lsp-row"
                data-location-result="true"
                data-preview-status={entry.previewStatus}
                aria-label={
                  isEn
                    ? `Open ${entry.relativePath}, line ${entry.line}, column ${entry.column}`
                    : `打开 ${entry.relativePath} 第 ${entry.line} 行第 ${entry.column} 列`
                }
                onClick={() => onSelectLocation(entry)}
              >
                {entry.kind && (
                  <span className="mc-file-viewer-lsp-kind" data-kind={entry.kind}>
                    {filterLabel(entry.kind)}
                  </span>
                )}
                <span className="mc-file-viewer-lsp-path" title={entry.path}>
                  {entry.relativePath}:{entry.line}
                </span>
                {renderSnippet(entry)}
              </button>
            ))}
          </div>
        </>
      )}
    </section>
  );
}
