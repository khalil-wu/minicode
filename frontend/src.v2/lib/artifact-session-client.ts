import {
  desktop,
  type ArtifactChartType,
  type ArtifactSessionApplyOpsResult,
  type ArtifactSessionCreatePayload,
  type ArtifactSessionEvent,
  type ArtifactSessionExportResult,
  type ArtifactSessionSnapshot,
  type ArtifactSessionType,
  type ArtifactSlideshowState,
  type PresentationArtifactState,
  type PresentationSlideRecord,
  type SlideElementCrop,
  type SlideElementRecord,
  type SpreadsheetArtifactState,
  type SpreadsheetCellRecord,
  type SpreadsheetChartRecord,
  type SpreadsheetObjectRecord,
  type SpreadsheetSheetRecord,
} from "../desktop/runtime";

export {
  closeArtifactEditor,
  detectArtifactTypeForPath,
  getArtifactEditorRoute,
  openArtifactEditor,
  subscribeArtifactEditorRoute,
  useArtifactEditorRoute,
  type ArtifactEditorRoute,
} from "./artifact-editor-navigation";

export const SUPPORTED_ARTIFACT_CHART_TYPES: readonly ArtifactChartType[] = [
  "bar",
  "line",
  "pie",
  "area",
  "scatter",
  "histogram",
  "waterfall",
  "funnel",
  "treemap",
  "combo",
] as const;

export const MAX_FORMULA_LENGTH = 8_192;
export const MAX_FORMULA_DEPTH = 64;

const SAFE_CSS_HEX_RE = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/;
const SAFE_CSS_NAMED_RE = /^[a-zA-Z]{3,24}$/;
const SAFE_CSS_COLOR_FN_RE = /^(?:rgb|rgba|hsl|hsla)\(\s*[0-9.%\s,/+-]+(?:deg|rad|turn)?[0-9.%\s,/+-]*\)$/i;
const SAFE_CSS_GRADIENT_RE = /^(?:linear|radial)-gradient\(\s*[a-zA-Z0-9#%,.\s/+-]+\)$/i;
const UNSAFE_CSS_TOKEN_RE = /[;{}<>'"\\]|url\s*\(|expression\s*\(|javascript:|data:|@import/i;

/** Mirrors `desktop/artifact-session-host.js:sanitizeCssBackground` byte-for-byte. */
export function sanitizeCssBackground(raw: unknown): string {
  if (typeof raw !== "string") return "#ffffff";
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 256) return "#ffffff";
  if (UNSAFE_CSS_TOKEN_RE.test(trimmed)) return "#ffffff";
  if (
    SAFE_CSS_HEX_RE.test(trimmed)
    || SAFE_CSS_NAMED_RE.test(trimmed)
    || SAFE_CSS_COLOR_FN_RE.test(trimmed)
    || SAFE_CSS_GRADIENT_RE.test(trimmed)
  ) {
    return trimmed;
  }
  return "#ffffff";
}

/**
 * Normalizes a single crop edge value into host protocol range `0..1`.
 * Accepts legacy `> 1` percentage values gracefully when reading old snapshots.
 */
export function normalizeCropRatio(value: unknown, maxRatio = 1): number {
  const num = Number(value);
  if (!Number.isFinite(num) || num <= 0) return 0;
  const ratio = num > 1 ? num / 100 : num;
  return Math.max(0, Math.min(maxRatio, Math.round(ratio * 10_000) / 10_000));
}

export function cropRatioToPercent(value: unknown): number {
  return Math.round(normalizeCropRatio(value, 1) * 100);
}

export function normalizeSlideCropForHost(crop: Partial<SlideElementCrop> | null | undefined): SlideElementCrop | null {
  if (!crop || typeof crop !== "object") return null;
  return {
    top: normalizeCropRatio(crop.top, 0.45),
    right: normalizeCropRatio(crop.right, 0.45),
    bottom: normalizeCropRatio(crop.bottom, 0.45),
    left: normalizeCropRatio(crop.left, 0.45),
  };
}

/**
 * Authoritative slideshow open check compatible with both:
 * - Electron `desktop/window-manager.js:768-798`: `{ type, stageWindowOpen, notesWindowOpen }`
 * - Local fallback / legacy `{ open: boolean }`
 */
export function isSlideshowOpen(state: ArtifactSlideshowState | null | undefined): boolean {
  if (!state) return false;
  if (state.type === "closed" || state.ended === true) return false;
  return state.open === true || state.stageWindowOpen === true;
}

// ---------------------------------------------------------------------------
// Deterministic Safe Formula Evaluator (zero eval / Function; bounded depth & length)
// ---------------------------------------------------------------------------

export function columnIndexToLetters(index: number): string {
  let n = index + 1;
  let result = "";
  while (n > 0) {
    const rem = (n - 1) % 26;
    result = String.fromCharCode(65 + rem) + result;
    n = Math.floor((n - 1) / 26);
  }
  return result;
}

export function columnLettersToIndex(letters: string): number {
  let index = 0;
  const upper = letters.toUpperCase();
  for (let i = 0; i < upper.length; i += 1) {
    index = index * 26 + (upper.charCodeAt(i) - 64);
  }
  return index - 1;
}

export function parseCellRef(ref: string): { col: number; row: number; canonical: string } | null {
  const match = /^\s*\$?([A-Za-z]{1,3})\$?([1-9]\d{0,4})\s*$/.exec(ref);
  if (!match) return null;
  const colLetters = match[1].toUpperCase();
  const row = Number(match[2]);
  if (!Number.isInteger(row) || row < 1) return null;
  return {
    col: columnLettersToIndex(colLetters),
    row: row - 1,
    canonical: `${colLetters}${row}`,
  };
}

export function expandCellRange(rangeExpr: string): string[] {
  const trimmed = rangeExpr.trim();
  const parts = trimmed.split(":");
  if (parts.length === 1) {
    const single = parseCellRef(parts[0]);
    return single ? [single.canonical] : [];
  }
  if (parts.length !== 2) return [];
  const start = parseCellRef(parts[0]);
  const end = parseCellRef(parts[1]);
  if (!start || !end) return [];
  const minCol = Math.min(start.col, end.col);
  const maxCol = Math.max(start.col, end.col);
  const minRow = Math.min(start.row, end.row);
  const maxRow = Math.max(start.row, end.row);
  const refs: string[] = [];
  const MAX_CELLS = 5000;
  for (let r = minRow; r <= maxRow; r += 1) {
    for (let c = minCol; c <= maxCol; c += 1) {
      refs.push(`${columnIndexToLetters(c)}${r + 1}`);
      if (refs.length >= MAX_CELLS) return refs;
    }
  }
  return refs;
}

type FormulaValue = string | number | boolean | null;

function toNumericValue(raw: unknown): number | null {
  if (typeof raw === "number" && Number.isFinite(raw)) return raw;
  if (typeof raw === "boolean") return raw ? 1 : 0;
  if (typeof raw === "string" && raw.trim() !== "") {
    const n = Number(raw.trim());
    if (Number.isFinite(n)) return n;
  }
  return null;
}

function isTruthyFormulaValue(raw: FormulaValue): boolean {
  if (typeof raw === "boolean") return raw;
  if (typeof raw === "number") return raw !== 0;
  if (typeof raw === "string") {
    const upper = raw.trim().toUpperCase();
    if (!upper || upper === "FALSE" || upper === "0") return false;
    return true;
  }
  return false;
}

type FormulaToken =
  | { type: "num"; value: number }
  | { type: "str"; value: string }
  | { type: "ident"; value: string }
  | { type: "sheet"; value: string }
  | { type: "op"; value: string };

function tokenizeFormula(body: string): FormulaToken[] {
  const tokens: FormulaToken[] = [];
  let i = 0;
  while (i < body.length) {
    const ch = body[i];
    if (/\s/.test(ch)) {
      i += 1;
      continue;
    }
    if (ch === '"') {
      let end = i + 1;
      let str = "";
      while (end < body.length) {
        if (body[end] === '"') {
          if (body[end + 1] === '"') {
            str += '"';
            end += 2;
            continue;
          }
          break;
        }
        str += body[end];
        end += 1;
      }
      if (end >= body.length) throw new Error("#ERROR!");
      tokens.push({ type: "str", value: str });
      i = end + 1;
      continue;
    }
    if (ch === "'") {
      let end = i + 1;
      let name = "";
      while (end < body.length && body[end] !== "'") {
        name += body[end];
        end += 1;
      }
      if (end >= body.length || body[end + 1] !== "!") throw new Error("#ERROR!");
      tokens.push({ type: "sheet", value: name });
      i = end + 2;
      continue;
    }
    if (/[0-9]/.test(ch) || (ch === "." && /[0-9]/.test(body[i + 1] || ""))) {
      let end = i + 1;
      while (end < body.length && /[0-9.]/.test(body[end])) end += 1;
      const num = Number(body.slice(i, end));
      if (!Number.isFinite(num)) throw new Error("#ERROR!");
      tokens.push({ type: "num", value: num });
      i = end;
      continue;
    }
    if (/[A-Za-z_$]/.test(ch)) {
      let end = i + 1;
      while (end < body.length && /[A-Za-z0-9_$]/.test(body[end])) end += 1;
      const word = body.slice(i, end);
      if (body[end] === "!") {
        tokens.push({ type: "sheet", value: word });
        i = end + 1;
      } else {
        tokens.push({ type: "ident", value: word });
        i = end;
      }
      continue;
    }
    const two = body.slice(i, i + 2);
    if (two === "<=" || two === ">=" || two === "<>" || two === "!=") {
      tokens.push({ type: "op", value: two });
      i += 2;
      continue;
    }
    if ("+-*/(),:=<>".includes(ch)) {
      tokens.push({ type: "op", value: ch });
      i += 1;
      continue;
    }
    throw new Error("#ERROR!");
  }
  return tokens;
}

export function evaluateWorkbookFormulas(workbook: SpreadsheetArtifactState): void {
  const sheetsByName = new Map<string, SpreadsheetSheetRecord>();
  for (const s of workbook.sheets) {
    sheetsByName.set(s.name.toLowerCase(), s);
    sheetsByName.set(s.id.toLowerCase(), s);
  }
  const visiting = new Set<string>();
  const cache = new Map<string, FormulaValue>();

  const resolveCell = (
    targetSheet: SpreadsheetSheetRecord,
    canonical: string,
    depth: number,
  ): FormulaValue => {
    if (depth > MAX_FORMULA_DEPTH) return "#ERROR!";
    const cacheKey = `${targetSheet.id}!${canonical}`;
    if (cache.has(cacheKey)) return cache.get(cacheKey) ?? null;
    const cell = targetSheet.cells[canonical];
    if (!cell) return null;
    if (!cell.formula) {
      const val = cell.value ?? null;
      cell.computed = val;
      cache.set(cacheKey, val);
      return val;
    }
    if (visiting.has(cacheKey)) {
      cell.computed = "#CYCLE!";
      return "#CYCLE!";
    }
    if (cell.formula.length > MAX_FORMULA_LENGTH) {
      cell.computed = "#ERROR!";
      cache.set(cacheKey, "#ERROR!");
      return "#ERROR!";
    }
    visiting.add(cacheKey);
    try {
      const raw = cell.formula.trim();
      const body = raw.startsWith("=") ? raw.slice(1).trim() : raw;
      if (body.length > MAX_FORMULA_LENGTH) {
        throw new Error("#ERROR!");
      }
      const tokens = tokenizeFormula(body);
      let pos = 0;

      const resolveRangeValues = (sheetForRange: SpreadsheetSheetRecord, startRef: string, endRef: string, d: number): FormulaValue[] => {
        const refs = expandCellRange(`${startRef}:${endRef}`);
        return refs.map((ref) => resolveCell(sheetForRange, ref, d + 1));
      };

      const parseComparison = (d: number): FormulaValue => {
        if (d > MAX_FORMULA_DEPTH) throw new Error("#ERROR!");
        let left = parseAddSub(d + 1);
        while (pos < tokens.length) {
          const cur = tokens[pos];
          if (cur.type !== "op" || !["=", "<>", "!=", "<", "<=", ">", ">="].includes(cur.value)) break;
          const op = cur.value;
          pos += 1;
          const right = parseAddSub(d + 1);
          const ln = toNumericValue(left);
          const rn = toNumericValue(right);
          const cmp = (ln !== null && rn !== null)
            ? ln - rn
            : String(left ?? "").localeCompare(String(right ?? ""));
          if (op === "=") left = cmp === 0;
          else if (op === "<>" || op === "!=") left = cmp !== 0;
          else if (op === "<") left = cmp < 0;
          else if (op === "<=") left = cmp <= 0;
          else if (op === ">") left = cmp > 0;
          else if (op === ">=") left = cmp >= 0;
        }
        return left;
      };

      const parseAddSub = (d: number): FormulaValue => {
        if (d > MAX_FORMULA_DEPTH) throw new Error("#ERROR!");
        let left = parseMulDiv(d + 1);
        while (pos < tokens.length && tokens[pos].type === "op" && (tokens[pos].value === "+" || tokens[pos].value === "-")) {
          const op = tokens[pos].value;
          pos += 1;
          const right = parseMulDiv(d + 1);
          const ln = toNumericValue(left) ?? 0;
          const rn = toNumericValue(right) ?? 0;
          left = op === "+" ? ln + rn : ln - rn;
        }
        return left;
      };

      const parseMulDiv = (d: number): FormulaValue => {
        if (d > MAX_FORMULA_DEPTH) throw new Error("#ERROR!");
        let left = parseUnary(d + 1);
        while (pos < tokens.length && tokens[pos].type === "op" && (tokens[pos].value === "*" || tokens[pos].value === "/")) {
          const op = tokens[pos].value;
          pos += 1;
          const right = parseUnary(d + 1);
          const ln = toNumericValue(left) ?? 0;
          const rn = toNumericValue(right) ?? 0;
          if (op === "/" && rn === 0) throw new Error("#DIV/0!");
          left = op === "*" ? ln * rn : ln / rn;
        }
        return left;
      };

      const parseUnary = (d: number): FormulaValue => {
        if (d > MAX_FORMULA_DEPTH) throw new Error("#ERROR!");
        if (pos < tokens.length && tokens[pos].type === "op" && (tokens[pos].value === "+" || tokens[pos].value === "-")) {
          const op = tokens[pos].value;
          pos += 1;
          const val = toNumericValue(parseUnary(d + 1)) ?? 0;
          return op === "-" ? -val : val;
        }
        return parsePrimary(d + 1);
      };

      const parseFunctionArgList = (fnName: string, d: number): FormulaValue => {
        if (d > MAX_FORMULA_DEPTH) throw new Error("#ERROR!");
        if (fnName === "IF") {
          const cond = parseComparison(d + 1);
          if (tokens[pos]?.type !== "op" || tokens[pos].value !== ",") throw new Error("#ERROR!");
          pos += 1;
          const trueVal = parseComparison(d + 1);
          let falseVal: FormulaValue = false;
          if (tokens[pos]?.type === "op" && tokens[pos].value === ",") {
            pos += 1;
            falseVal = parseComparison(d + 1);
          }
          if (tokens[pos]?.type !== "op" || tokens[pos].value !== ")") throw new Error("#ERROR!");
          pos += 1;
          return isTruthyFormulaValue(cond) ? trueVal : falseVal;
        }

        const values: FormulaValue[] = [];
        while (pos < tokens.length && !(tokens[pos].type === "op" && tokens[pos].value === ")")) {
          // Check range argument: [Sheet!]A1:B2
          const savePos = pos;
          let rangeSheet = targetSheet;
          const sheetTok = tokens[pos];
          if (sheetTok?.type === "sheet") {
            const found = sheetsByName.get(sheetTok.value.toLowerCase());
            if (!found) throw new Error("#REF!");
            rangeSheet = found;
            pos += 1;
          }
          const startNode = tokens[pos];
          const colonNode = tokens[pos + 1];
          const endNode = tokens[pos + 2];
          if (
            startNode?.type === "ident"
            && colonNode?.type === "op"
            && colonNode.value === ":"
            && endNode?.type === "ident"
          ) {
            const startTok = startNode.value;
            const endTok = endNode.value;
            if (parseCellRef(startTok) && parseCellRef(endTok)) {
              pos += 3;
              values.push(...resolveRangeValues(rangeSheet, startTok, endTok, d + 1));
            } else {
              pos = savePos;
              values.push(parseComparison(d + 1));
            }
          } else {
            pos = savePos;
            values.push(parseComparison(d + 1));
          }
          if (tokens[pos]?.type === "op" && tokens[pos].value === ",") {
            pos += 1;
          } else {
            break;
          }
        }
        if (tokens[pos]?.type !== "op" || tokens[pos].value !== ")") throw new Error("#ERROR!");
        pos += 1;

        const nums = values.map(toNumericValue).filter((v): v is number => v !== null);
        if (fnName === "SUM") return nums.reduce((a, b) => a + b, 0);
        if (fnName === "AVERAGE" || fnName === "AVG") return nums.length ? nums.reduce((a, b) => a + b, 0) / nums.length : 0;
        if (fnName === "MIN") return nums.length ? Math.min(...nums) : 0;
        if (fnName === "MAX") return nums.length ? Math.max(...nums) : 0;
        if (fnName === "COUNT") return nums.length;
        if (fnName === "ABS") return nums.length ? Math.abs(nums[0]) : 0;
        if (fnName === "ROUND") {
          const val = nums[0] ?? 0;
          const digits = Math.max(0, Math.min(10, Math.trunc(nums[1] ?? 0)));
          const factor = 10 ** digits;
          return Math.round(val * factor) / factor;
        }
        throw new Error("#NAME?");
      };

      const parsePrimary = (d: number): FormulaValue => {
        if (d > MAX_FORMULA_DEPTH) throw new Error("#ERROR!");
        const tok = tokens[pos];
        if (!tok) throw new Error("#ERROR!");
        if (tok.type === "num") {
          pos += 1;
          return tok.value;
        }
        if (tok.type === "str") {
          pos += 1;
          return tok.value;
        }
        if (tok.type === "op" && tok.value === "(") {
          pos += 1;
          const val = parseComparison(d + 1);
          if (tokens[pos]?.type !== "op" || tokens[pos].value !== ")") throw new Error("#ERROR!");
          pos += 1;
          return val;
        }
        if (tok.type === "sheet") {
          const sheetRef = sheetsByName.get(tok.value.toLowerCase());
          pos += 1;
          if (!sheetRef) throw new Error("#REF!");
          const cellTok = tokens[pos];
          if (!cellTok || cellTok.type !== "ident") throw new Error("#REF!");
          const parsed = parseCellRef(cellTok.value);
          if (!parsed) throw new Error("#REF!");
          pos += 1;
          return resolveCell(sheetRef, parsed.canonical, d + 1);
        }
        if (tok.type === "ident") {
          const upper = tok.value.toUpperCase();
          pos += 1;
          if (tokens[pos]?.type === "op" && tokens[pos].value === "(") {
            pos += 1;
            return parseFunctionArgList(upper, d + 1);
          }
          if (upper === "TRUE") return true;
          if (upper === "FALSE") return false;
          const parsed = parseCellRef(tok.value);
          if (parsed) {
            return resolveCell(targetSheet, parsed.canonical, d + 1);
          }
          throw new Error("#NAME?");
        }
        throw new Error("#ERROR!");
      };

      let out = parseComparison(depth + 1);
      if (pos !== tokens.length) throw new Error("#ERROR!");
      if (typeof out === "number" && Number.isFinite(out)) {
        out = Math.round(out * 1e10) / 1e10;
      }
      cell.computed = out;
      cache.set(cacheKey, out);
      return out;
    } catch (err) {
      const msg = err instanceof Error && err.message.startsWith("#") ? err.message : "#ERROR!";
      cell.computed = msg;
      cache.set(cacheKey, msg);
      return msg;
    } finally {
      visiting.delete(cacheKey);
    }
  };

  for (const sheet of workbook.sheets) {
    for (const key of Object.keys(sheet.cells)) {
      resolveCell(sheet, key, 0);
    }
  }
}

export function evaluateSheetFormulas(sheet: SpreadsheetSheetRecord): void {
  evaluateWorkbookFormulas({ activeSheetId: sheet.id, sheets: [sheet] });
}

export function buildInitialSpreadsheetFromCsv(csvText: string, sheetName = "Sheet1"): SpreadsheetArtifactState {
  const cells: Record<string, SpreadsheetCellRecord> = {};
  const lines = csvText.replace(/\r\n/g, "\n").split("\n").filter((line, idx, arr) => idx < arr.length - 1 || line.length > 0);
  const maxRows = Math.min(lines.length, 200);
  for (let r = 0; r < maxRows; r += 1) {
    const line = lines[r];
    const values: string[] = [];
    let current = "";
    let inQuotes = false;
    for (let i = 0; i < line.length; i += 1) {
      const ch = line[i];
      if (ch === '"') {
        if (inQuotes && line[i + 1] === '"') {
          current += '"';
          i += 1;
        } else {
          inQuotes = !inQuotes;
        }
      } else if (ch === "," && !inQuotes) {
        values.push(current);
        current = "";
      } else {
        current += ch;
      }
    }
    values.push(current);
    const maxCols = Math.min(values.length, 40);
    for (let c = 0; c < maxCols; c += 1) {
      const raw = values[c].trim();
      if (!raw) continue;
      const canonical = `${columnIndexToLetters(c)}${r + 1}`;
      const isFormula = raw.startsWith("=");
      const asNum = !isFormula ? Number(raw) : Number.NaN;
      cells[canonical] = {
        value: isFormula ? null : (Number.isFinite(asNum) && raw !== "" ? asNum : raw),
        formula: isFormula ? raw : null,
        computed: isFormula ? null : (Number.isFinite(asNum) && raw !== "" ? asNum : raw),
        style: r === 0 ? { bold: true } : null,
      };
    }
  }
  const sheet: SpreadsheetSheetRecord = {
    id: "sheet-1",
    name: sheetName,
    cells,
    charts: [],
    objects: [],
  };
  const workbook: SpreadsheetArtifactState = { activeSheetId: sheet.id, sheets: [sheet] };
  evaluateWorkbookFormulas(workbook);
  return workbook;
}

export function exportSheetToCsv(sheet: SpreadsheetSheetRecord): string {
  let maxRow = 0;
  let maxCol = 0;
  for (const key of Object.keys(sheet.cells)) {
    const parsed = parseCellRef(key);
    if (!parsed) continue;
    if (parsed.row > maxRow) maxRow = parsed.row;
    if (parsed.col > maxCol) maxCol = parsed.col;
  }
  const rows: string[] = [];
  for (let r = 0; r <= maxRow; r += 1) {
    const cols: string[] = [];
    for (let c = 0; c <= maxCol; c += 1) {
      const ref = `${columnIndexToLetters(c)}${r + 1}`;
      const cell = sheet.cells[ref];
      const raw = cell ? String(cell.computed ?? cell.value ?? "") : "";
      const escaped = /[",\n\r]/.test(raw) ? `"${raw.replace(/"/g, '""')}"` : raw;
      cols.push(escaped);
    }
    rows.push(cols.join(","));
  }
  return `${rows.join("\n")}\n`;
}

// ---------------------------------------------------------------------------
// Local Fallback Engine (used strictly when Electron artifactSession IPC is absent)
// ---------------------------------------------------------------------------

const localSessions = new Map<string, ArtifactSessionSnapshot>();
const localEventListeners = new Set<(event: ArtifactSessionEvent) => void>();

function createDefaultState(artifactType: ArtifactSessionType): unknown {
  if (artifactType === "spreadsheet") {
    return {
      activeSheetId: "sheet-1",
      sheets: [
        {
          id: "sheet-1",
          name: "Sheet1",
          cells: {},
          charts: [],
          objects: [],
        },
      ],
    } satisfies SpreadsheetArtifactState;
  }
  if (artifactType === "presentation") {
    return {
      activeSlideId: "slide-1",
      slides: [
        {
          id: "slide-1",
          background: "#ffffff",
          elements: [
            {
              id: "el-title-1",
              kind: "text",
              x: 64,
              y: 72,
              width: 680,
              height: 96,
              text: "Untitled Presentation",
              fontSize: 32,
              color: "#111827",
            },
          ],
          speakerNotes: "",
        },
      ],
    } satisfies PresentationArtifactState;
  }
  return { blocks: [] };
}

function validateStrictHostCrop(crop: unknown): SlideElementCrop | null {
  if (crop === null || crop === undefined) return null;
  if (typeof crop !== "object") throw new Error("Invalid presentation crop payload.");
  const src = crop as Record<string, unknown>;
  const out: SlideElementCrop = { top: 0, right: 0, bottom: 0, left: 0 };
  for (const key of ["top", "right", "bottom", "left"] as const) {
    if (src[key] !== undefined) {
      const n = Number(src[key]);
      if (!Number.isFinite(n) || n < 0 || n > 1) {
        throw new Error(`Invalid presentation crop.${key} value (expected 0..1).`);
      }
      out[key] = n;
    }
  }
  return out;
}

function applyLocalOp(session: ArtifactSessionSnapshot, op: Record<string, unknown> & { type: string }): Record<string, unknown> {
  if (session.artifactType === "spreadsheet") {
    const wb = session.state as SpreadsheetArtifactState;
    const findSheet = (id?: unknown) => wb.sheets.find((s) => s.id === id) || wb.sheets[0];
    switch (op.type) {
      case "sheet.add": {
        const id = typeof op.sheetId === "string" && op.sheetId.trim() ? op.sheetId.trim() : `sheet-${wb.sheets.length + 1}-${Date.now().toString(36)}`;
        const name = typeof op.name === "string" && op.name.trim() ? op.name.trim() : `Sheet${wb.sheets.length + 1}`;
        wb.sheets.push({ id, name, cells: {}, charts: [], objects: [] });
        wb.activeSheetId = id;
        return { applied: true, sheetId: id };
      }
      case "sheet.rename": {
        const s = findSheet(op.sheetId);
        if (!s || typeof op.name !== "string" || !op.name.trim()) return { applied: false };
        s.name = op.name.trim();
        return { applied: true, sheetId: s.id };
      }
      case "sheet.delete": {
        if (wb.sheets.length <= 1) throw new Error("Workbook must retain at least one sheet.");
        wb.sheets = wb.sheets.filter((s) => s.id !== op.sheetId);
        if (wb.activeSheetId === op.sheetId) wb.activeSheetId = wb.sheets[0].id;
        return { applied: true };
      }
      case "cell.set": {
        const s = findSheet(op.sheetId);
        const parsed = parseCellRef(String(op.cell || ""));
        if (!s || !parsed) throw new Error(`Invalid cell ref: ${String(op.cell || "")}`);
        const formula = typeof op.formula === "string" && op.formula.trim()
          ? op.formula.trim()
          : (typeof op.value === "string" && op.value.trim().startsWith("=") ? op.value.trim() : null);
        const existing = s.cells[parsed.canonical];
        s.cells[parsed.canonical] = {
          value: formula ? null : ((op.value as string | number | boolean | null) ?? null),
          formula,
          computed: null,
          style: op.style && typeof op.style === "object"
            ? { ...(existing?.style || {}), ...(op.style as Record<string, unknown>) }
            : (existing?.style || null),
        };
        evaluateWorkbookFormulas(wb);
        return { applied: true, cell: parsed.canonical, computed: s.cells[parsed.canonical].computed };
      }
      case "cell.clear": {
        const s = findSheet(op.sheetId);
        const parsed = parseCellRef(String(op.cell || ""));
        if (!s || !parsed) return { applied: false };
        delete s.cells[parsed.canonical];
        evaluateWorkbookFormulas(wb);
        return { applied: true };
      }
      case "cell.style": {
        const s = findSheet(op.sheetId);
        const parsed = parseCellRef(String(op.cell || ""));
        if (!s || !parsed || !op.style || typeof op.style !== "object") return { applied: false };
        const existing = s.cells[parsed.canonical] ?? { value: null, formula: null, computed: null, style: null };
        existing.style = { ...(existing.style || {}), ...(op.style as Record<string, unknown>) };
        s.cells[parsed.canonical] = existing;
        return { applied: true };
      }
      case "chart.upsert": {
        const s = findSheet(op.sheetId);
        const chart = op.chart as Partial<SpreadsheetChartRecord> | undefined;
        if (!s || !chart) return { applied: false };
        const id = chart.id?.trim() || `chart-${Date.now().toString(36)}`;
        const record: SpreadsheetChartRecord = {
          id,
          type: (SUPPORTED_ARTIFACT_CHART_TYPES.includes(chart.type as ArtifactChartType) ? chart.type : "bar") as ArtifactChartType,
          title: chart.title || "",
          dataRange: chart.dataRange || "",
          series: Array.isArray(chart.series) ? chart.series : [],
          position: chart.position ?? { x: 0, y: 0, width: 420, height: 240 },
          options: chart.options ?? {},
        };
        const idx = s.charts.findIndex((c) => c.id === id);
        if (idx >= 0) s.charts[idx] = record;
        else s.charts.push(record);
        return { applied: true, chartId: id };
      }
      case "chart.delete": {
        const s = findSheet(op.sheetId);
        if (!s) return { applied: false };
        s.charts = s.charts.filter((c) => c.id !== op.chartId);
        return { applied: true };
      }
      case "object.upsert": {
        const s = findSheet(op.sheetId);
        const obj = op.object as Partial<SpreadsheetObjectRecord> | undefined;
        if (!s || !obj || !obj.kind) return { applied: false };
        const id = obj.id?.trim() || `obj-${Date.now().toString(36)}`;
        const record: SpreadsheetObjectRecord = {
          id,
          kind: obj.kind,
          src: obj.src,
          alt: obj.alt,
          text: obj.text,
          label: obj.label,
          checked: obj.checked,
          linkedCell: obj.linkedCell,
          position: obj.position ?? { x: 0, y: 0, width: 160, height: 48 },
        };
        const idx = s.objects.findIndex((o) => o.id === id);
        if (idx >= 0) s.objects[idx] = record;
        else s.objects.push(record);
        return { applied: true, objectId: id };
      }
      case "object.delete": {
        const s = findSheet(op.sheetId);
        if (!s) return { applied: false };
        s.objects = s.objects.filter((o) => o.id !== op.objectId);
        return { applied: true };
      }
      default:
        throw new Error(`Unsupported spreadsheet op: ${op.type}`);
    }
  }

  if (session.artifactType === "presentation") {
    const deck = session.state as PresentationArtifactState;
    const findSlide = (id?: unknown) => deck.slides.find((s) => s.id === id) || deck.slides[0];
    switch (op.type) {
      case "slide.add": {
        const id = typeof op.slideId === "string" && op.slideId.trim()
          ? op.slideId.trim()
          : `slide-${deck.slides.length + 1}-${Date.now().toString(36)}`;
        const slide: PresentationSlideRecord = {
          id,
          background: sanitizeCssBackground(op.background),
          elements: [],
          speakerNotes: typeof op.speakerNotes === "string" ? op.speakerNotes : "",
        };
        const idx = typeof op.index === "number" && op.index >= 0 && op.index <= deck.slides.length
          ? op.index
          : deck.slides.length;
        deck.slides.splice(idx, 0, slide);
        deck.activeSlideId = id;
        return { applied: true, slideId: id, index: idx };
      }
      case "slide.delete": {
        if (deck.slides.length <= 1) throw new Error("Presentation must retain at least one slide.");
        deck.slides = deck.slides.filter((s) => s.id !== op.slideId);
        if (deck.activeSlideId === op.slideId) deck.activeSlideId = deck.slides[0].id;
        return { applied: true };
      }
      case "slide.reorder": {
        if (!Array.isArray(op.order)) return { applied: false };
        const map = new Map(deck.slides.map((s) => [s.id, s]));
        const next: PresentationSlideRecord[] = [];
        for (const id of op.order) {
          const s = map.get(String(id));
          if (s) {
            next.push(s);
            map.delete(String(id));
          }
        }
        for (const rem of map.values()) next.push(rem);
        deck.slides = next;
        return { applied: true };
      }
      case "slide.setSpeakerNotes": {
        const slide = findSlide(op.slideId);
        if (!slide) return { applied: false };
        slide.speakerNotes = typeof op.speakerNotes === "string" ? op.speakerNotes : "";
        return { applied: true };
      }
      case "slide.updateBackground": {
        const slide = findSlide(op.slideId);
        if (!slide) return { applied: false };
        slide.background = sanitizeCssBackground(op.background);
        return { applied: true };
      }
      case "element.upsert": {
        const slide = findSlide(op.slideId);
        const el = op.element as Partial<SlideElementRecord> | undefined;
        if (!slide || !el || !el.kind) return { applied: false };
        const id = el.id?.trim() || `el-${Date.now().toString(36)}`;
        const idx = slide.elements.findIndex((item) => item.id === id);
        const existing = idx >= 0 ? slide.elements[idx] : undefined;
        const validatedCrop = el.crop !== undefined ? validateStrictHostCrop(el.crop) : (existing?.crop ?? null);
        const merged: SlideElementRecord = {
          ...(existing || {}),
          ...el,
          id,
          kind: el.kind,
          x: Number.isFinite(Number(el.x)) ? Number(el.x) : (existing?.x ?? 60),
          y: Number.isFinite(Number(el.y)) ? Number(el.y) : (existing?.y ?? 60),
          width: Number.isFinite(Number(el.width)) ? Number(el.width) : (existing?.width ?? 280),
          height: Number.isFinite(Number(el.height)) ? Number(el.height) : (existing?.height ?? 140),
          ...(validatedCrop ? { crop: validatedCrop } : {}),
        };
        if (idx >= 0) slide.elements[idx] = merged;
        else slide.elements.push(merged);
        return { applied: true, elementId: id };
      }
      case "element.delete": {
        const slide = findSlide(op.slideId);
        if (!slide) return { applied: false };
        slide.elements = slide.elements.filter((e) => e.id !== op.elementId);
        return { applied: true };
      }
      default:
        throw new Error(`Unsupported presentation op: ${op.type}`);
    }
  }
  return { applied: false };
}

export interface ArtifactSessionHandle<TState> {
  mode: "desktop-host" | "local-browser";
  snapshot: ArtifactSessionSnapshot<TState>;
}

export const artifactSessionClient = {
  hasDesktopHost(): boolean {
    return typeof desktop()?.artifactSession?.create === "function";
  },

  async create<TState>(payload: ArtifactSessionCreatePayload): Promise<ArtifactSessionHandle<TState>> {
    const api = desktop()?.artifactSession;
    if (api && typeof api.create === "function") {
      if (typeof api.ensureHost === "function") {
        await api.ensureHost();
      }
      const snapshot = await api.create<TState>(payload);
      return { mode: "desktop-host", snapshot };
    }
    const id = payload.sessionId?.trim() || `local-art-${Date.now().toString(36)}`;
    const now = Date.now();
    const state = (payload.initialState ?? createDefaultState(payload.artifactType)) as TState;
    const snapshot: ArtifactSessionSnapshot<TState> = {
      sessionId: id,
      artifactType: payload.artifactType,
      title: payload.title?.trim() || (payload.artifactType === "spreadsheet" ? "Untitled Workbook" : "Untitled Presentation"),
      filePath: payload.filePath ?? null,
      revision: 0,
      lamportClock: 0,
      dirty: false,
      paused: false,
      pauseReason: null,
      syncState: "synced",
      lastSavedRevision: 0,
      limits: { maxOps: 2000, maxBytes: 4 * 1024 * 1024, opCount: 0, estimatedBytes: 0 },
      annotations: [],
      createdAt: now,
      updatedAt: now,
      state: JSON.parse(JSON.stringify(state)) as TState,
    };
    localSessions.set(id, snapshot as ArtifactSessionSnapshot);
    return { mode: "local-browser", snapshot };
  },

  async get<TState>(sessionId: string): Promise<ArtifactSessionSnapshot<TState> | null> {
    const api = desktop()?.artifactSession;
    if (api && typeof api.get === "function") {
      return api.get<TState>(sessionId);
    }
    const local = localSessions.get(sessionId);
    return local ? (JSON.parse(JSON.stringify(local)) as ArtifactSessionSnapshot<TState>) : null;
  },

  async applyOps<TState>(
    sessionId: string,
    ops: Array<Record<string, unknown> & { type: string }>,
    actorId = "viewer:renderer",
  ): Promise<ArtifactSessionApplyOpsResult<TState>> {
    const api = desktop()?.artifactSession;
    if (api && typeof api.applyOps === "function") {
      return api.applyOps<TState>({ sessionId, ops, actorId });
    }
    const session = localSessions.get(sessionId);
    if (!session) throw new Error(`Artifact session not found: ${sessionId}`);
    const results = ops.map((op) => applyLocalOp(session, op));
    session.revision += 1;
    session.lamportClock += ops.length;
    session.dirty = true;
    session.syncState = "dirty";
    session.updatedAt = Date.now();
    session.limits.opCount += ops.length;
    const snapshot = JSON.parse(JSON.stringify(session)) as ArtifactSessionSnapshot<TState>;
    for (const listener of localEventListeners) {
      listener({ event: "session.patched", sessionId, revision: session.revision, dirty: true, snapshot });
    }
    return {
      sessionId,
      revision: session.revision,
      lamportClock: session.lamportClock,
      dirty: session.dirty,
      results,
      snapshot,
    };
  },

  async markSaved(sessionId: string): Promise<ArtifactSessionSnapshot> {
    const api = desktop()?.artifactSession;
    if (api && typeof api.markSaved === "function") {
      return api.markSaved(sessionId);
    }
    const session = localSessions.get(sessionId);
    if (!session) throw new Error(`Artifact session not found: ${sessionId}`);
    session.dirty = false;
    session.lastSavedRevision = session.revision;
    session.syncState = "synced";
    session.updatedAt = Date.now();
    return JSON.parse(JSON.stringify(session)) as ArtifactSessionSnapshot;
  },

  async retrySync<TState>(sessionId: string): Promise<ArtifactSessionSnapshot<TState>> {
    const api = desktop()?.artifactSession;
    if (api && typeof api.retrySync === "function") {
      return api.retrySync<TState>(sessionId);
    }
    const session = localSessions.get(sessionId);
    if (!session) throw new Error(`Artifact session not found: ${sessionId}`);
    session.syncState = session.dirty ? "dirty" : "synced";
    return JSON.parse(JSON.stringify(session)) as ArtifactSessionSnapshot<TState>;
  },

  async exportSession(
    sessionId: string,
    format: "xlsx" | "pptx" | "html" | "json",
  ): Promise<ArtifactSessionExportResult> {
    const api = desktop()?.artifactSession;
    if (api && typeof api.export === "function") {
      return api.export({ sessionId, format });
    }
    const session = localSessions.get(sessionId);
    if (!session) throw new Error(`Artifact session not found: ${sessionId}`);
    const content = JSON.stringify(session, null, 2);
    const bytes = new TextEncoder().encode(content);
    let binary = "";
    for (let i = 0; i < bytes.length; i += 1) binary += String.fromCharCode(bytes[i]);
    return {
      sessionId,
      artifactType: session.artifactType,
      format: "json",
      mimeType: "application/json",
      revision: session.revision,
      sizeBytes: bytes.length,
      dataBase64: typeof btoa === "function" ? btoa(binary) : "",
    };
  },

  async close(sessionId: string): Promise<void> {
    const api = desktop()?.artifactSession;
    if (api && typeof api.close === "function") {
      await api.close(sessionId);
      return;
    }
    localSessions.delete(sessionId);
  },

  async openSlideshow(payload: {
    sessionId: string;
    title?: string;
    slides: PresentationSlideRecord[];
    currentSlideIndex?: number;
    withNotes?: boolean;
    fullscreen?: boolean;
  }): Promise<ArtifactSlideshowState> {
    const api = desktop()?.artifactSession;
    if (api && typeof api.openSlideshow === "function") {
      return api.openSlideshow(payload);
    }
    return {
      sessionId: payload.sessionId,
      type: "opened",
      open: true,
      stageWindowOpen: true,
      notesWindowOpen: Boolean(payload.withNotes),
      title: payload.title,
      currentSlideIndex: payload.currentSlideIndex ?? 0,
      totalSlides: payload.slides.length,
      withNotes: Boolean(payload.withNotes),
      fullscreen: Boolean(payload.fullscreen),
    };
  },

  async syncSlideshow(payload: {
    sessionId: string;
    slides?: PresentationSlideRecord[];
    currentSlideIndex?: number;
    withNotes?: boolean;
    fullscreen?: boolean;
  }): Promise<ArtifactSlideshowState | null> {
    const api = desktop()?.artifactSession;
    if (api && typeof api.syncSlideshow === "function") {
      return api.syncSlideshow(payload);
    }
    return {
      sessionId: payload.sessionId,
      type: "synced",
      open: true,
      stageWindowOpen: true,
      notesWindowOpen: Boolean(payload.withNotes),
      currentSlideIndex: payload.currentSlideIndex ?? 0,
      totalSlides: payload.slides?.length ?? 1,
      withNotes: payload.withNotes,
      fullscreen: payload.fullscreen,
    };
  },

  async closeSlideshow(sessionId: string): Promise<void> {
    const api = desktop()?.artifactSession;
    if (api && typeof api.closeSlideshow === "function") {
      await api.closeSlideshow(sessionId);
    }
  },

  onEvent(callback: (event: ArtifactSessionEvent) => void): () => void {
    const api = desktop()?.artifactSession;
    if (api && typeof api.onEvent === "function") {
      return api.onEvent(callback);
    }
    localEventListeners.add(callback);
    return () => {
      localEventListeners.delete(callback);
    };
  },

  onSlideshowState(callback: (state: ArtifactSlideshowState) => void): () => void {
    const api = desktop()?.artifactSession;
    if (api && typeof api.onSlideshowState === "function") {
      return api.onSlideshowState(callback);
    }
    return () => {};
  },
};
