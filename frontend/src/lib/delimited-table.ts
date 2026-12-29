export interface ParsedDelimitedTable {
  headers: string[];
  rows: string[][];
}

export interface DelimitedLayout {
  bom: boolean;
  rows: { width: number; quoted?: Set<number>; formulaSources?: Map<number, string>; ending: string }[];
}

/**
 * RFC 4180 compliant CSV / TSV record parser supporting quoted fields,
 * escaped quotes (""), embedded CR/LF newlines, custom delimiter (comma or tab),
 * and preserving legitimate empty fields while trimming only trailing all-empty rows.
 */
export function parseDelimitedRecords(
  content: string,
  delimiter: "," | "\t" = ",",
  layout?: DelimitedLayout,
  options?: { strict?: boolean },
): string[][] {
  const records: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;
  let fieldStarted = false;
  let quoted: Set<number> | undefined;
  function finishRow(ending: string) {
    row.push(field);
    layout?.rows.push({ width: row.length, quoted, ending });
    records.push(row);
    row = [];
    quoted = undefined;
    field = "";
    fieldStarted = false;
  }

  const normalized = content.replace(/^\uFEFF/, "");
  if (normalized.length === 0) return [];

  for (let i = 0; i < normalized.length; i += 1) {
    const ch = normalized[i];
    if (inQuotes) {
      if (ch === '"') {
        if (normalized[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
      continue;
    }

    if (ch === '"' && !fieldStarted) {
      if (layout) (quoted ??= new Set()).add(row.length);
      inQuotes = true;
      fieldStarted = true;
    } else if (ch === delimiter) {
      row.push(field);
      field = "";
      fieldStarted = false;
    } else if (ch === "\r" || ch === "\n") {
      const ending = ch === "\r" && normalized[i + 1] === "\n" ? "\r\n" : ch;
      i += ending.length - 1;
      finishRow(ending);
    } else {
      field += ch;
      fieldStarted = true;
    }
  }

  // Preview stays permissive. Editable and import sources must fail on damaged quotes.
  if ((layout || options?.strict) && inQuotes) throw new Error("Unterminated quoted field.");
  if (fieldStarted || field.length > 0 || row.length > 0) finishRow("");
  if (layout) return records;

  // Only remove trailing all-empty rows (matching Codex 697097.19f96cd070.js parser).
  while (records.length > 0 && records[records.length - 1].every((cell) => cell.length === 0)) {
    records.pop();
  }

  if (records.length === 0) return [];
  const columnCount = records.reduce((max, rec) => Math.max(max, rec.length), 0);
  return records.map((rec) =>
    rec.length < columnCount
      ? [...rec, ...Array.from({ length: columnCount - rec.length }, () => "")]
      : rec,
  );
}

/**
 * RFC 4180 compliant CSV / TSV parser supporting quoted fields,
 * escaped quotes (""), and embedded newlines.
 */
export function parseDelimitedTable(content: string, delimiter: "," | "\t" = ","): ParsedDelimitedTable {
  const records = parseDelimitedRecords(content, delimiter);
  if (records.length === 0) return { headers: [], rows: [] };
  const columnCount = records.reduce((max, rec) => Math.max(max, rec.length), 0);
  // Preserve leading/intermediate all-empty rows and raw header text (including empty cells)
  // to align with host/client delimited import; view layers apply display fallbacks such as `Column N`.
  const headers = Array.from({ length: columnCount }, (_, idx) => records[0][idx] ?? "");
  const rows = records.slice(1).map((rec) =>
    Array.from({ length: columnCount }, (_, idx) => rec[idx] ?? ""),
  );
  return { headers, rows };
}

export function isDelimitedTableFile(filePath: string): "," | "\t" | null {
  const lower = filePath.toLowerCase();
  if (lower.endsWith(".csv")) return ",";
  if (lower.endsWith(".tsv")) return "\t";
  return null;
}
