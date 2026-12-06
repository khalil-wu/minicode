import { useMemo, useState } from "react";
import { ArrowDown, ArrowUp, Search, X } from "../lib/icons";
import { useI18n } from "../i18n";
import { parseDelimitedTable } from "./file-viewer-extras";

export function FileViewerCsvPreview({
  content,
  delimiter,
  onShowRaw,
}: {
  content: string;
  delimiter: "," | "\t";
  onShowRaw: () => void;
}) {
  const { locale } = useI18n();
  const isEn = locale === "en-US";
  const [filter, setFilter] = useState("");
  const [sortColumn, setSortColumn] = useState<number | null>(null);
  const [sortDir, setSortDir] = useState<"asc" | "desc">("asc");

  const table = useMemo(() => parseDelimitedTable(content, delimiter), [content, delimiter]);

  const displayedRows = useMemo(() => {
    const q = filter.trim().toLowerCase();
    const filtered = q
      ? table.rows.filter((row) => row.some((cell) => cell.toLowerCase().includes(q)))
      : table.rows;
    if (sortColumn === null) return filtered;
    const dir = sortDir === "asc" ? 1 : -1;
    return [...filtered].sort((left, right) => {
      const a = left[sortColumn] ?? "";
      const b = right[sortColumn] ?? "";
      const numA = Number(a);
      const numB = Number(b);
      if (a !== "" && b !== "" && !Number.isNaN(numA) && !Number.isNaN(numB)) {
        return (numA - numB) * dir;
      }
      return a.localeCompare(b) * dir;
    });
  }, [table.rows, filter, sortColumn, sortDir]);

  const toggleSort = (colIdx: number) => {
    if (sortColumn === colIdx) {
      if (sortDir === "asc") setSortDir("desc");
      else setSortColumn(null);
    } else {
      setSortColumn(colIdx);
      setSortDir("asc");
    }
  };

  return (
    <div className="mc-file-viewer-csv" data-testid="file-viewer-csv-preview">
      <div className="mc-file-viewer-csv-bar">
        <label className="mc-file-viewer-csv-filter">
          <Search size={13} aria-hidden="true" />
          <input
            type="text"
            aria-label={isEn ? "Filter table rows" : "筛选表格行"}
            placeholder={isEn ? "Filter rows…" : "筛选表格行…"}
            value={filter}
            onChange={(event) => setFilter(event.target.value)}
          />
          {filter && (
            <button type="button" aria-label={isEn ? "Clear filter" : "清除筛选"} onClick={() => setFilter("")}>
              <X size={12} aria-hidden="true" />
            </button>
          )}
        </label>
        <span className="mc-file-viewer-csv-meta">
          {isEn
            ? `${displayedRows.length} / ${table.rows.length} rows · ${table.headers.length} columns`
            : `${displayedRows.length} / ${table.rows.length} 行 · ${table.headers.length} 列`}
        </span>
        <button type="button" className="mc-file-viewer-csv-toggle" onClick={onShowRaw}>
          {isEn ? "Raw text" : "查看原文"}
        </button>
      </div>
      <div className="mc-file-viewer-csv-scroll">
        <table className="mc-file-viewer-csv-table">
          <thead>
            <tr>
              <th className="mc-file-viewer-csv-rownum">#</th>
              {table.headers.map((header, idx) => (
                <th key={`${idx}-${header}`}>
                  <button
                    type="button"
                    className="mc-file-viewer-csv-sort-btn"
                    aria-label={isEn ? `Sort by ${header}` : `按 ${header} 排序`}
                    onClick={() => toggleSort(idx)}
                  >
                    <span>{header}</span>
                    {sortColumn === idx && (sortDir === "asc" ? <ArrowUp size={12} /> : <ArrowDown size={12} />)}
                  </button>
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {displayedRows.map((row, rowIdx) => (
              <tr key={rowIdx}>
                <td className="mc-file-viewer-csv-rownum">{rowIdx + 1}</td>
                {row.map((cell, cellIdx) => (
                  <td key={cellIdx} title={cell}>{cell}</td>
                ))}
              </tr>
            ))}
            {displayedRows.length === 0 && (
              <tr>
                <td colSpan={Math.max(1, table.headers.length + 1)} className="mc-file-viewer-csv-empty">
                  {isEn ? "No matching rows." : "无匹配数据行。"}
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
}
