import { useMemo, useState } from "react";
import { ArrowDown, ArrowUp, Search, X } from "../../lib/icons";
import { useI18n } from "../../i18n";
import { parseDelimitedTable } from "../../lib/delimited-table";

const DECIMAL_NUMBER_STRING_RE = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;
const CSV_TEXT_COLLATOR = new Intl.Collator("en-US", { sensitivity: "accent" });

// Match host/client parseDecimalNumberString and delimited import semantics:
// only exact (unpadded), finite decimal/scientific strings sort numerically;
// JS radixes ("0x10", "0b10", "0o10"), Infinity/NaN, formulas, and whitespace-padded
// or whitespace-only cells remain text.
function parseDecimalNumberString(raw: string): number | null {
  const trimmed = raw.trim();
  if (!DECIMAL_NUMBER_STRING_RE.test(trimmed)) return null;
  const parsed = Number(trimmed);
  return Number.isFinite(parsed) ? parsed : null;
}

function parseCsvNumericCell(raw: string): number | null {
  const trimmed = raw.trim();
  if (trimmed === "" || trimmed.startsWith("=") || trimmed !== raw) return null;
  return parseDecimalNumberString(trimmed);
}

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
      const numA = parseCsvNumericCell(a);
      const numB = parseCsvNumericCell(b);
      if (numA !== null && numB !== null) {
        return (numA - numB) * dir;
      }
      return CSV_TEXT_COLLATOR.compare(a, b) * dir;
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
              {table.headers.map((header, idx) => {
                const displayHeader = header.length > 0 ? header : `Column ${idx + 1}`;
                return (
                  <th key={`${idx}-${displayHeader}`}>
                    <button
                      type="button"
                      className="mc-file-viewer-csv-sort-btn"
                      aria-label={isEn ? `Sort by ${displayHeader}` : `按 ${displayHeader} 排序`}
                      onClick={() => toggleSort(idx)}
                    >
                      <span>{displayHeader}</span>
                      {sortColumn === idx && (sortDir === "asc" ? <ArrowUp size={12} /> : <ArrowDown size={12} />)}
                    </button>
                  </th>
                );
              })}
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
