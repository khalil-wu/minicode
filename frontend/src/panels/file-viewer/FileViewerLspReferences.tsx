import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { AlertTriangle, LoaderCircle, MessageSquare, X } from "../../lib/icons";
import { useI18n } from "../../i18n";
import type { LspLocationEntry } from "./lsp-locations";
import type { LspNavMethod, LspQueryStatus } from "./lsp-client";
import "./FileViewerLspReferences.css";
import { isImeComposingEvent } from "../../hooks/useFocusTrap";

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

// 154702.c7580ba5b7.js, ep / eM. Labels use the raw service key, including
// the distinction between a declaration and a legacy provider's definition.
const referenceLabels = new Map<string, [string, string]>([
  ["declaration", ["声明", "Declarations"]],
  ["definition", ["定义", "Definitions"]],
  ["read", ["读取", "Reads"]],
  ["write", ["写入", "Writes"]],
  ["call", ["调用", "Calls"]],
]);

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
  const tabList = useRef<HTMLDivElement>(null);
  const resultList = useRef<HTMLDivElement>(null);
  const panelPrefix = useId();

  useEffect(() => {
    setFilter("");
  }, [method, symbolName, loading]);

  const filterLabel = (type: string): string => {
    if (!type) return isEn ? "All" : "全部";
    return referenceLabels.get(type)?.[isEn ? 1 : 0] ?? type;
  };

  const methodTitle: Record<LspNavMethod, [string, string]> = {
    definition: ["定义", "Definitions"],
    typeDefinition: ["类型定义", "Type definitions"],
    implementation: ["实现", "Implementations"],
    references: ["引用", "References"],
  };

  // Codex 154702.c7580ba5b7.js, ep: unknown types follow the configured
  // types in locale order. The empty key is reserved for the unfiltered view.
  const order = capabilities?.referenceTypeOrder;
  const visibleTabs = useMemo(() => {
    if (method !== "references") return [];
    const types = new Set(locations.map(referenceType).filter((type): type is string => !!type));
    if (types.size < 2) return [];
    const keys = Array.isArray(order) ? order : [];
    const rank = (type: string) => {
      const index = keys.indexOf(type);
      return index < 0 ? keys.length : index;
    };
    return ["", ...Array.from(types).sort((a, b) => rank(a) - rank(b) || a.localeCompare(b))];
  }, [method, locations, order]);
  const showFilterBar = visibleTabs.length > 0;
  const activeFilter = visibleTabs.includes(filter) ? filter : "";
  const filtered = useMemo(
    () => activeFilter ? locations.filter((entry) => referenceType(entry) === activeFilter) : locations,
    [locations, activeFilter],
  );

  const panelId = (index: number) => index === 0 ? panelPrefix : `${panelPrefix}-${index - 1}`;
  const selectedIndex = visibleTabs.indexOf(activeFilter);
  const activePanelId = showFilterBar ? panelId(selectedIndex) : undefined;
  // ep uses a distinct references status for a successful zero, a partial
  // count (including zero), and a request with no result yet. See zh-CN 35279–83.
  const partial = status === "incomplete" || status === "unconfigured";
  const emptyReferences = method === "references" && !loading && !partial && filtered.length === 0;
  const count = filtered.length.toLocaleString(locale);
  const countLabel = loading ? (isEn ? "Loading…" : "正在加载…")
    : partial ? `${count}+`
    : isEn ? `${count} ${filtered.length === 1 ? "Result" : "Results"}` : `${count} 条结果`;

  const selectFilter = (type: string) => {
    if (type === activeFilter) return;
    setFilter(type);
    if (resultList.current) resultList.current.scrollTop = 0;
  };

  // ep owns Tab and vertical movement. fdHE handles the horizontal tab list.
  const handleKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (event.defaultPrevented || isImeComposingEvent(event) || event.altKey || event.ctrlKey || event.metaKey) return;
    if (event.key === "Escape") {
      event.stopPropagation();
      onClose();
      return;
    }
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      const rows = Array.from(resultList.current?.querySelectorAll<HTMLButtonElement>("[data-location-result]") ?? []);
      if (!rows.length) return;
      event.preventDefault();
      const current = rows.findIndex(row => row === event.target);
      const next = current + (event.key === "ArrowDown" ? 1 : -1);
      rows[Math.max(0, Math.min(rows.length - 1, next))].focus();
      return;
    }
    if (!tabList.current) return;
    const tabs = Array.from(tabList.current.querySelectorAll<HTMLButtonElement>('[role="tab"]'));
    let next: number;
    if (event.key === "Tab") {
      next = (selectedIndex + (event.shiftKey ? -1 : 1) + tabs.length) % tabs.length;
    } else {
      const current = tabs.findIndex(tab => tab === event.target);
      if (current < 0 || event.shiftKey) return;
      if (event.key === "Home") next = 0;
      else if (event.key === "End") next = tabs.length - 1;
      else if (event.key === "ArrowRight" || event.key === "ArrowLeft") {
        const rtl = getComputedStyle(tabList.current).direction === "rtl";
        const forward = event.key === (rtl ? "ArrowLeft" : "ArrowRight");
        next = (current + (forward ? 1 : -1) + tabs.length) % tabs.length;
      } else return;
    }
    event.preventDefault();
    event.stopPropagation();
    selectFilter(visibleTabs[next]);
    tabs[next].focus();
    if (event.key === "Tab") tabs[next].scrollIntoView?.({ block: "nearest", inline: "nearest" });
  };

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
      onKeyDown={handleKeyDown}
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
            <div className="mc-file-viewer-lsp-filters">
              <div ref={tabList} className="mc-file-viewer-lsp-tabs" role="tablist" tabIndex={-1}
                aria-label={isEn ? "Reference types" : "引用类型"}>
                {visibleTabs.map((kind, index) => (
                  <button
                    key={kind}
                    id={`${panelId(index)}-tab`}
                    type="button"
                    role="tab"
                    aria-controls={panelId(index)}
                    aria-selected={activeFilter === kind}
                    tabIndex={activeFilter === kind ? 0 : -1}
                    className="mc-file-viewer-lsp-filter-btn"
                    onClick={() => selectFilter(kind)}
                  >
                    {filterLabel(kind)}
                  </button>
                ))}
              </div>
              <kbd className="mc-file-viewer-lsp-switch-key">Tab</kbd>
            </div>
          )}

          <div ref={resultList} className="mc-file-viewer-lsp-list"
            id={activePanelId} role={showFilterBar ? "tabpanel" : undefined}
            aria-labelledby={activePanelId ? `${activePanelId}-tab` : undefined}>
            {emptyReferences && (
              <div className="mc-file-viewer-lsp-empty" role="status">{isEn ? "No usages found" : "未找到用法"}</div>
            )}
            {method !== "references" && loading && <div className="mc-file-viewer-lsp-state" role="status">{isEn ? "Querying language server…" : "正在查询语言服务器…"}</div>}
            {method !== "references" && !loading && filtered.length === 0 && (
              <div className="mc-file-viewer-lsp-state">
                <span>{isEn ? "No locations found" : "未找到任何位置"}</span>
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
                    : `打开 ${entry.relativePath}，第 ${entry.line} 行，第 ${entry.column} 列`
                }
                onClick={() => onSelectLocation(entry)}
              >
                {entry.kind && (
                  <span className="mc-file-viewer-lsp-kind" data-kind={entry.kind}>
                    {filterLabel(referenceType(entry) ?? entry.kind)}
                  </span>
                )}
                <span className="mc-file-viewer-lsp-path" title={entry.path}>
                  {entry.relativePath}:{entry.line}
                </span>
                {renderSnippet(entry)}
              </button>
            ))}
          </div>
          {method === "references" && !emptyReferences && (
            <div className="mc-file-viewer-lsp-count" role="status" aria-busy={loading} aria-label={countLabel}>
              {loading && <LoaderCircle aria-hidden="true" size={12} className="animate-spin" />}
              {countLabel}
            </div>
          )}
        </>
      )}
    </section>
  );
}
