import { useMemo, useState } from "react";
import { AlertTriangle, MessageSquare, X } from "../lib/icons";
import { useI18n } from "../i18n";
import type { LspLocationEntry, LspNavMethod, LspReferenceFilter } from "./file-viewer-extras";

const FILTERS: readonly LspReferenceFilter[] = ["all", "read", "write", "definition", "import"];

export function FileViewerLspReferences({
  method,
  symbolName,
  language,
  loading,
  error,
  locations,
  onSelectLocation,
  onFixInChat,
  onClose,
}: {
  method: LspNavMethod;
  symbolName: string;
  language: string;
  loading: boolean;
  error: string;
  locations: LspLocationEntry[];
  onSelectLocation: (entry: LspLocationEntry) => void;
  onFixInChat: () => void;
  onClose: () => void;
}) {
  const { locale } = useI18n();
  const isEn = locale === "en-US";
  const [filter, setFilter] = useState<LspReferenceFilter>("all");

  const filterLabel = (kind: LspReferenceFilter): string => {
    const map: Record<LspReferenceFilter, [string, string]> = {
      all: ["全部", "All"],
      read: ["读取", "Read"],
      write: ["写入", "Write"],
      definition: ["定义", "Definition"],
      import: ["导入", "Import"],
    };
    return isEn ? map[kind][1] : map[kind][0];
  };

  const methodTitle: Record<LspNavMethod, [string, string]> = {
    definition: ["定义", "Definitions"],
    typeDefinition: ["类型定义", "Type Definitions"],
    implementation: ["实现", "Implementations"],
    references: ["引用", "References"],
  };

  const counts = useMemo(() => {
    const map: Record<LspReferenceFilter, number> = {
      all: locations.length,
      read: 0,
      write: 0,
      definition: 0,
      import: 0,
    };
    for (const loc of locations) map[loc.kind] += 1;
    return map;
  }, [locations]);

  const filtered = useMemo(
    () => (filter === "all" ? locations : locations.filter((loc) => loc.kind === filter)),
    [locations, filter],
  );

  return (
    <section
      className="mc-file-viewer-lsp-panel"
      aria-label={isEn ? "Code navigation results" : "代码导航结果"}
      data-testid="file-viewer-lsp-panel"
      onKeyDown={(event) => {
        if (event.key === "Tab") {
          event.preventDefault();
          const idx = FILTERS.indexOf(filter);
          setFilter(FILTERS[(idx + (event.shiftKey ? -1 : 1) + FILTERS.length) % FILTERS.length]);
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
        <div className="mc-file-viewer-lsp-error" role="alert">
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
          <div className="mc-file-viewer-lsp-filters" role="tablist" aria-label={isEn ? "Reference filter" : "引用分类筛选"}>
            {FILTERS.map((kind) => (
              <button
                key={kind}
                type="button"
                role="tab"
                aria-selected={filter === kind}
                className="mc-file-viewer-lsp-filter-btn"
                data-active={filter === kind ? "true" : undefined}
                onClick={() => setFilter(kind)}
              >
                {filterLabel(kind)} ({counts[kind]})
              </button>
            ))}
          </div>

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
                onClick={() => onSelectLocation(entry)}
              >
                <span className="mc-file-viewer-lsp-kind" data-kind={entry.kind}>{filterLabel(entry.kind)}</span>
                <span className="mc-file-viewer-lsp-path">{entry.relativePath}:{entry.line}</span>
                <code className="mc-file-viewer-lsp-snippet">{entry.snippet}</code>
              </button>
            ))}
          </div>
        </>
      )}
    </section>
  );
}
