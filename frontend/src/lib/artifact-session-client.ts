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
  type SlideElementBorder,
  type SlideElementCrop,
  type SlideElementRecord,
  type SpreadsheetArtifactState,
  type SpreadsheetCellRecord,
  type SpreadsheetChartRecord,
  type SpreadsheetObjectRecord,
  type SpreadsheetSheetRecord,
} from "../desktop/runtime";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { compareWriteWorkspaceFile } from "../protocol/workspace";
import type { WorkspaceRequestOwner } from "../protocol/workspace-owner";
import { isAbsoluteWorkspacePath, normalizeWorkspacePath, workspaceFilePathsEqual, workspacePathWithin, workspaceRootsEqual } from "./workspace-path";
import { parseDelimitedRecords, type DelimitedLayout } from "../panels/file-viewer-extras";
import type { ArtifactSourceFormat } from "./artifact-editor-navigation";

export {
  closeArtifactEditor,
  detectArtifactTypeForPath,
  getArtifactEditorRoute,
  openArtifactEditor,
  subscribeArtifactEditorRoute,
  useArtifactEditorRoute,
  type ArtifactEditorRoute,
  type ArtifactSourceFormat,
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

const MAX_XLSX_COL = 16_383; // 0-based: A (0) .. XFD (16383), i.e. 16,384 Excel columns
const MAX_XLSX_ROW = 1_048_576;

export function parseCellRef(ref: string): { col: number; row: number; canonical: string } | null {
  const match = /^\s*\$?([A-Za-z]{1,3})\$?([1-9][0-9]*)\s*$/.exec(ref);
  if (!match) return null;
  const colLetters = match[1].toUpperCase();
  const col = columnLettersToIndex(colLetters);
  const row = Number.parseInt(match[2], 10);
  if (col < 0 || col > MAX_XLSX_COL || !Number.isInteger(row) || row < 1 || row > MAX_XLSX_ROW) return null;
  return {
    col,
    row: row - 1,
    canonical: `${colLetters}${row}`,
  };
}

const MAX_FORMULA_RANGE_CELLS = 10_000;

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
  for (let r = minRow; r <= maxRow; r += 1) {
    for (let c = minCol; c <= maxCol; c += 1) {
      refs.push(`${columnIndexToLetters(c)}${r + 1}`);
      if (refs.length >= MAX_FORMULA_RANGE_CELLS) return refs;
    }
  }
  return refs;
}

type FormulaValue = string | number | boolean | null;

// ECMA-376 ST_Error values valid for OOXML t="e" formula error cells.
// Non-standard internal errors (#CYCLE!, #LIMIT!, #ERROR!) must remain t="str".
const OOXML_ERROR_VALUES = new Set(["#DIV/0!", "#VALUE!", "#REF!", "#NAME?", "#N/A", "#NUM!", "#NULL!"]);
const FORMULA_ERROR_SET = new Set([...OOXML_ERROR_VALUES, "#CYCLE!", "#LIMIT!", "#ERROR!"]);
type FormulaErrorCode = "#DIV/0!" | "#VALUE!" | "#REF!" | "#NAME?" | "#N/A" | "#NUM!" | "#NULL!" | "#CYCLE!" | "#LIMIT!" | "#ERROR!";

function isFormulaErrorValue(raw: unknown): raw is FormulaErrorCode {
  return typeof raw === "string" && FORMULA_ERROR_SET.has(raw);
}

const DECIMAL_NUMBER_STRING_RE = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;

// Match Excel numeric string coercion: accept decimal/scientific strings only and
// reject JavaScript-only radixes ("0x10", "0b10", "0o10", "0XFF", etc.).
function parseDecimalNumberString(raw: string): number | null {
  const trimmed = raw.trim();
  if (!DECIMAL_NUMBER_STRING_RE.test(trimmed)) return null;
  const n = Number(trimmed);
  return Number.isFinite(n) ? n : null;
}

// Arithmetic coercion matching Excel: empty cells (null) coerce to 0,
// decimal numeric strings coerce to their numeric value, booleans coerce to 1/0,
// and non-numeric strings (including "", whitespace, and JS hex/bin/oct strings) yield null (#VALUE!).
function toArithmeticNumber(raw: FormulaValue): number | null {
  if (raw === null) return 0;
  if (typeof raw === "number") return Number.isFinite(raw) ? raw : null;
  if (typeof raw === "boolean") return raw ? 1 : 0;
  if (typeof raw === "string") return parseDecimalNumberString(raw);
  return null;
}

function formulaValueRank(val: FormulaValue): number {
  if (typeof val === "number") return 0;
  if (typeof val === "string") return 1;
  if (typeof val === "boolean") return 2;
  return 1;
}

const MAX_FORMULA_STRING_LENGTH = 32_767;
const FORMULA_TEXT_COLLATOR = new Intl.Collator("en-US", { sensitivity: "accent" });
const FORMULA_ERROR_LITERAL_LIST = ["#DIV/0!", "#VALUE!", "#REF!", "#NAME?", "#NUM!", "#NULL!", "#N/A"];

function matchFormulaErrorLiteral(text: string, start: number): string | null {
  if (text[start] !== "#") return null;
  const upperSlice = text.slice(start, start + 8).toUpperCase();
  for (const code of FORMULA_ERROR_LITERAL_LIST) {
    if (upperSlice.startsWith(code)) {
      const nextCh = text[start + code.length] || "";
      if (code === "#N/A" && /[A-Za-z0-9_$!]/.test(nextCh)) return null;
      if (code !== "#N/A" && /[A-Za-z0-9_$]/.test(nextCh)) return null;
      return code;
    }
  }
  return null;
}

function toConcatString(val: FormulaValue): string {
  if (val === null || val === undefined) return "";
  if (typeof val === "boolean") return val ? "TRUE" : "FALSE";
  return String(val);
}

function compareFormulaValues(left: FormulaValue, op: string, right: FormulaValue): boolean {
  // Excel/OOXML uncoerced empty-cell equality: a direct empty cell reference (null)
  // compares equal to "", 0, FALSE, or another empty cell, while standalone =Z99 still yields 0.
  let lhs = left;
  let rhs = right;
  if (lhs === null && rhs === null) {
    lhs = "";
    rhs = "";
  } else if (lhs === null) {
    lhs = typeof rhs === "string" ? "" : (typeof rhs === "boolean" ? false : 0);
  } else if (rhs === null) {
    rhs = typeof lhs === "string" ? "" : (typeof lhs === "boolean" ? false : 0);
  }
  const leftRank = formulaValueRank(lhs);
  const rightRank = formulaValueRank(rhs);
  let cmp: number;
  if (leftRank !== rightRank) {
    // Excel type-rank ordering: number (0) < text (1) < boolean (2).
    cmp = leftRank - rightRank;
  } else if (leftRank === 0) {
    cmp = (lhs as number) < (rhs as number) ? -1 : ((lhs as number) > (rhs as number) ? 1 : 0);
  } else if (leftRank === 2) {
    cmp = Number(lhs) - Number(rhs);
  } else {
    // Excel text comparisons are case-insensitive and accent-sensitive, using an
    // explicit invariant locale so host LC_ALL (e.g. tr-TR I/i, sv-SE ä/ö) cannot alter results.
    cmp = FORMULA_TEXT_COLLATOR.compare(String(lhs ?? ""), String(rhs ?? ""));
  }
  if (op === "=") return cmp === 0;
  if (op === "<>" || op === "!=") return cmp !== 0;
  if (op === "<") return cmp < 0;
  if (op === "<=") return cmp <= 0;
  if (op === ">") return cmp > 0;
  if (op === ">=") return cmp >= 0;
  return false;
}

// Upstream VVgb (908223.3c5679e262.js): null/undefined -> false (via ?? 0),
// boolean -> itself, number -> n !== 0, string -> exact untrimmed case-insensitive
// "TRUE"/"FALSE" only, any other string -> #VALUE!.
function coerceIfCondition(raw: FormulaValue): boolean | "#VALUE!" {
  if (raw === null || raw === undefined) return false;
  if (typeof raw === "boolean") return raw;
  if (typeof raw === "number") return raw !== 0;
  if (typeof raw === "string") {
    const upper = raw.toUpperCase();
    if (upper === "TRUE") return true;
    if (upper === "FALSE") return false;
    return "#VALUE!";
  }
  return "#VALUE!";
}

function getExactNumericSourceText(rawText: unknown, val: unknown): string | null {
  if (typeof rawText !== "string" || typeof val !== "number" || !Number.isFinite(val)) return null;
  const parsed = parseDecimalNumberString(rawText);
  if (parsed === null || parsed !== val) return null;
  return rawText;
}

// Exact decimal scaling for Excel ROUND (half away from zero) so binary float
// representations like 1.005, 2.675, and -1.005 round without scaling drift.
// Operates on the IEEE-754 double value (matching Excel's 15-significant-digit
// numeric precision); >15-digit `numericSourceText` is preserved for raw cell
// round-trip/export only and is NOT fed into ROUND.
function roundExcelDecimal(val: number, rawDigits = 0): number {
  if (!Number.isFinite(val) || val === 0) return 0;
  const digits = Math.max(-10, Math.min(10, Math.trunc(rawDigits))) || 0;
  const negative = val < 0;
  const absStr = Math.abs(val).toString();
  const match = /^(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/.exec(absStr);
  if (!match) return 0;
  const intPart = match[1];
  const fracPart = match[2] || "";
  const exp = match[3] ? Number(match[3]) : 0;
  const combined = intPart + fracPart;
  const allDigits = combined.replace(/^0+/, "");
  if (!allDigits) return 0;
  const leadingZeros = combined.length - allDigits.length;
  const cut = intPart.length + exp - leadingZeros + digits;

  let roundedDigits: string;
  if (cut <= 0) {
    if (cut === 0 && allDigits.charCodeAt(0) >= 53) {
      roundedDigits = "1";
    } else {
      return 0;
    }
  } else if (cut >= allDigits.length) {
    return val;
  } else {
    const kept = allDigits.slice(0, cut).split("");
    if (allDigits.charCodeAt(cut) >= 53) {
      let carry = 1;
      for (let i = kept.length - 1; i >= 0 && carry; i -= 1) {
        const d = kept[i].charCodeAt(0) - 48 + carry;
        if (d === 10) {
          kept[i] = "0";
          carry = 1;
        } else {
          kept[i] = String(d);
          carry = 0;
        }
      }
      if (carry) kept.unshift("1");
    }
    roundedDigits = kept.join("");
  }

  const out = Number(`${negative ? "-" : ""}${roundedDigits}e${-digits}`);
  return out === 0 ? 0 : out;
}

type FormulaToken =
  | { type: "num"; value: number; raw: string }
  | { type: "str"; value: string }
  | { type: "err"; value: string }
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
      while (end < body.length) {
        if (body[end] === "'") {
          if (body[end + 1] === "'") {
            name += "'";
            end += 2;
            continue;
          }
          break;
        }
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
      if (end < body.length && (body[end] === "e" || body[end] === "E")) {
        let expEnd = end + 1;
        if (expEnd < body.length && (body[expEnd] === "+" || body[expEnd] === "-")) expEnd += 1;
        const expDigitsStart = expEnd;
        while (expEnd < body.length && /[0-9]/.test(body[expEnd])) expEnd += 1;
        if (expEnd === expDigitsStart) throw new Error("#ERROR!");
        end = expEnd;
      }
      const rawNum = body.slice(i, end);
      const num = Number(rawNum);
      if (!Number.isFinite(num)) throw new Error("#ERROR!");
      tokens.push({ type: "num", value: num, raw: rawNum });
      i = end;
      continue;
    }
    if (/[A-Za-z_$]/.test(ch)) {
      let end = i + 1;
      while (end < body.length && /[A-Za-z0-9_$]/.test(body[end])) end += 1;
      const word = body.slice(i, end);
      if (body[end] === "!" && body[end + 1] !== "=") {
        tokens.push({ type: "sheet", value: word });
        i = end + 1;
      } else {
        tokens.push({ type: "ident", value: word });
        i = end;
      }
      continue;
    }
    const errLiteral = matchFormulaErrorLiteral(body, i);
    if (errLiteral) {
      tokens.push({ type: "err", value: errLiteral });
      i += errLiteral.length;
      continue;
    }
    const two = body.slice(i, i + 2);
    if (two === "<=" || two === ">=" || two === "<>" || two === "!=") {
      tokens.push({ type: "op", value: two });
      i += 2;
      continue;
    }
    if ("+-*/(),:=<>&".includes(ch)) {
      tokens.push({ type: "op", value: ch });
      i += 1;
      continue;
    }
    throw new Error("#ERROR!");
  }
  return tokens;
}

export function evaluateWorkbookFormulas(workbook: SpreadsheetArtifactState): void {
  // Codex 906573.57e7fbe8f9.js, resolveFormulaSheetName: first name in workbook order, never a sheet ID.
  const sheetsByName = new Map<string, SpreadsheetSheetRecord>();
  for (const s of workbook.sheets) {
    const name = s.name.toUpperCase();
    if (!sheetsByName.has(name)) sheetsByName.set(name, s);
  }
  const lookupSheet = (rawName: string): SpreadsheetSheetRecord | undefined => {
    const trimmed = rawName.trim();
    return trimmed ? sheetsByName.get(trimmed.toUpperCase()) : undefined;
  };
  const visiting = new Set<string>();
  const cache = new Map<string, FormulaValue>();
  const exactCache = new Map<string, string | null>();
  let lastExact: string | null = null;
  let computedWithOp = false;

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
    if (typeof cell.formula !== "string" || !cell.formula.trim().startsWith("=")) {
      const val = cell.value ?? null;
      cell.computed = val;
      delete cell.computedNumericText;
      cache.set(cacheKey, val);
      exactCache.set(cacheKey, getExactNumericSourceText(cell.numericSourceText, val));
      return val;
    }
    if (visiting.has(cacheKey)) {
      cell.computed = "#CYCLE!";
      delete cell.computedNumericText;
      return "#CYCLE!";
    }
    if (cell.formula.length > MAX_FORMULA_LENGTH) {
      cell.computed = "#ERROR!";
      delete cell.computedNumericText;
      cache.set(cacheKey, "#ERROR!");
      exactCache.set(cacheKey, null);
      return "#ERROR!";
    }
    const outerLastExact = lastExact;
    const outerComputedWithOp = computedWithOp;
    lastExact = null;
    computedWithOp = false;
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
        const start = parseCellRef(startRef);
        const end = parseCellRef(endRef);
        if (!start || !end) return [];
        const width = Math.abs(end.col - start.col) + 1;
        const height = Math.abs(end.row - start.row) + 1;
        if (width * height > MAX_FORMULA_RANGE_CELLS) {
          throw new Error("#LIMIT!");
        }
        const refs = expandCellRange(`${startRef}:${endRef}`);
        return refs.map((ref) => resolveCell(sheetForRange, ref, d + 1));
      };

      const validateComparisonSyntax = (d: number): void => {
        if (d > MAX_FORMULA_DEPTH) throw new Error("#ERROR!");
        validateConcatSyntax(d + 1);
        while (pos < tokens.length) {
          const cur = tokens[pos];
          if (cur.type !== "op" || !["=", "<>", "!=", "<", "<=", ">", ">="].includes(cur.value)) break;
          pos += 1;
          validateConcatSyntax(d + 1);
        }
      };

      const validateConcatSyntax = (d: number): void => {
        if (d > MAX_FORMULA_DEPTH) throw new Error("#ERROR!");
        validateAddSubSyntax(d + 1);
        while (pos < tokens.length && tokens[pos].type === "op" && tokens[pos].value === "&") {
          pos += 1;
          validateAddSubSyntax(d + 1);
        }
      };

      const validateAddSubSyntax = (d: number): void => {
        if (d > MAX_FORMULA_DEPTH) throw new Error("#ERROR!");
        validateMulDivSyntax(d + 1);
        while (pos < tokens.length && tokens[pos].type === "op" && (tokens[pos].value === "+" || tokens[pos].value === "-")) {
          pos += 1;
          validateMulDivSyntax(d + 1);
        }
      };

      const validateMulDivSyntax = (d: number): void => {
        if (d > MAX_FORMULA_DEPTH) throw new Error("#ERROR!");
        validateUnarySyntax(d + 1);
        while (pos < tokens.length && tokens[pos].type === "op" && (tokens[pos].value === "*" || tokens[pos].value === "/")) {
          pos += 1;
          validateUnarySyntax(d + 1);
        }
      };

      const validateUnarySyntax = (d: number): void => {
        if (d > MAX_FORMULA_DEPTH) throw new Error("#ERROR!");
        if (pos < tokens.length && tokens[pos].type === "op" && (tokens[pos].value === "+" || tokens[pos].value === "-")) {
          pos += 1;
          validateUnarySyntax(d + 1);
          return;
        }
        validatePrimarySyntax(d + 1);
      };

      const validatePrimarySyntax = (d: number): void => {
        if (d > MAX_FORMULA_DEPTH) throw new Error("#ERROR!");
        const tok = tokens[pos];
        if (!tok) throw new Error("#ERROR!");
        if (tok.type === "num" || tok.type === "str" || tok.type === "err") {
          pos += 1;
          return;
        }
        if (tok.type === "op" && tok.value === "(") {
          pos += 1;
          validateComparisonSyntax(d + 1);
          if (tokens[pos]?.type !== "op" || tokens[pos].value !== ")") throw new Error("#ERROR!");
          pos += 1;
          return;
        }
        if (tok.type === "sheet") {
          pos += 1;
          const cellTok = tokens[pos];
          if (!cellTok || cellTok.type !== "ident") throw new Error("#ERROR!");
          pos += 1;
          return;
        }
        if (tok.type === "ident") {
          const upper = tok.value.toUpperCase();
          pos += 1;
          if (tokens[pos]?.type === "op" && tokens[pos].value === "(") {
            pos += 1;
            if (upper === "IF") {
              // Upstream 243078.578606fbf8.js @25900 parses IF with arbitrary arg count and MissingArg;
              // upstream 908223.3c5679e262.js @1152471 (ehvA.h) returns #VALUE! at runtime when arg count < 2 or > 3.
              while (pos < tokens.length && !(tokens[pos].type === "op" && tokens[pos].value === ")")) {
                if (tokens[pos]?.type === "op" && tokens[pos].value === ",") {
                  pos += 1;
                  continue;
                }
                validateComparisonSyntax(d + 1);
                if (tokens[pos]?.type === "op" && tokens[pos].value === ",") {
                  pos += 1;
                } else {
                  break;
                }
              }
              if (tokens[pos]?.type !== "op" || tokens[pos].value !== ")") throw new Error("#ERROR!");
              pos += 1;
              return;
            }
            const isAggregateFn = (
              upper === "SUM"
              || upper === "AVERAGE"
              || upper === "AVG"
              || upper === "MIN"
              || upper === "MAX"
              || upper === "COUNT"
              || upper === "COUNTA"
            );
            while (pos < tokens.length && !(tokens[pos].type === "op" && tokens[pos].value === ")")) {
              if (isAggregateFn && tokens[pos]?.type === "op" && tokens[pos].value === ",") {
                pos += 1;
                continue;
              }
              const savePos = pos;
              const sheetTok = tokens[pos];
              if (sheetTok?.type === "sheet") pos += 1;
              const startNode = tokens[pos];
              const colonNode = tokens[pos + 1];
              const endNode = tokens[pos + 2];
              if (
                startNode?.type === "ident"
                && colonNode?.type === "op"
                && colonNode.value === ":"
                && endNode?.type === "ident"
              ) {
                pos += 3;
              } else {
                pos = savePos;
                validateComparisonSyntax(d + 1);
              }
              if (tokens[pos]?.type === "op" && tokens[pos].value === ",") {
                pos += 1;
                if (!isAggregateFn && tokens[pos]?.type === "op" && tokens[pos].value === ")") {
                  throw new Error("#ERROR!");
                }
              } else {
                break;
              }
            }
            if (tokens[pos]?.type !== "op" || tokens[pos].value !== ")") throw new Error("#ERROR!");
            pos += 1;
            return;
          }
          return;
        }
        throw new Error("#ERROR!");
      };

      const evalRuntimeRight = (fn: () => FormulaValue): { value: FormulaValue; err: string | null } => {
        try {
          return { value: fn(), err: null };
        } catch (err) {
          const msg = err instanceof Error && err.message.startsWith("#") ? err.message : "#ERROR!";
          if (msg === "#ERROR!") throw err;
          return { value: null, err: msg };
        }
      };

      const parseComparison = (d: number, preserveEmpty = false): FormulaValue => {
        if (d > MAX_FORMULA_DEPTH) throw new Error("#ERROR!");
        let left = parseConcat(d + 1, true);
        let hasComparison = false;
        while (pos < tokens.length) {
          const cur = tokens[pos];
          if (cur.type !== "op" || !["=", "<>", "!=", "<", "<=", ">", ">="].includes(cur.value)) break;
          hasComparison = true;
          const op = cur.value;
          pos += 1;
          const rightResult = evalRuntimeRight(() => parseConcat(d + 1, true));
          if (isFormulaErrorValue(left)) throw new Error(left);
          if (rightResult.err !== null) throw new Error(rightResult.err);
          if (isFormulaErrorValue(rightResult.value)) throw new Error(rightResult.value);
          left = compareFormulaValues(left, op, rightResult.value);
          lastExact = null;
          computedWithOp = true;
        }
        return !hasComparison && left === null && !preserveEmpty ? 0 : left;
      };

      const parseConcat = (d: number, preserveEmpty = false): FormulaValue => {
        if (d > MAX_FORMULA_DEPTH) throw new Error("#ERROR!");
        let left = parseAddSub(d + 1, preserveEmpty);
        while (pos < tokens.length && tokens[pos].type === "op" && tokens[pos].value === "&") {
          pos += 1;
          const rightResult = evalRuntimeRight(() => parseAddSub(d + 1, true));
          if (isFormulaErrorValue(left)) throw new Error(left);
          if (rightResult.err !== null) throw new Error(rightResult.err);
          if (isFormulaErrorValue(rightResult.value)) throw new Error(rightResult.value);
          const combined = `${toConcatString(left)}${toConcatString(rightResult.value)}`;
          if (combined.length > MAX_FORMULA_STRING_LENGTH) throw new Error("#LIMIT!");
          left = combined;
          lastExact = null;
          computedWithOp = true;
        }
        return left;
      };

      const parseAddSub = (d: number, preserveEmpty = false): FormulaValue => {
        if (d > MAX_FORMULA_DEPTH) throw new Error("#ERROR!");
        let left = parseMulDiv(d + 1, preserveEmpty);
        while (pos < tokens.length && tokens[pos].type === "op" && (tokens[pos].value === "+" || tokens[pos].value === "-")) {
          const op = tokens[pos].value;
          pos += 1;
          const rightResult = evalRuntimeRight(() => parseMulDiv(d + 1, false));
          if (isFormulaErrorValue(left)) throw new Error(left);
          const ln = toArithmeticNumber(left);
          if (ln === null) throw new Error("#VALUE!");
          if (rightResult.err !== null) throw new Error(rightResult.err);
          if (isFormulaErrorValue(rightResult.value)) throw new Error(rightResult.value);
          const rn = toArithmeticNumber(rightResult.value);
          if (rn === null) throw new Error("#VALUE!");
          left = op === "+" ? ln + rn : ln - rn;
          lastExact = null;
          computedWithOp = true;
        }
        return left;
      };

      const parseMulDiv = (d: number, preserveEmpty = false): FormulaValue => {
        if (d > MAX_FORMULA_DEPTH) throw new Error("#ERROR!");
        let left = parseUnary(d + 1, preserveEmpty);
        while (pos < tokens.length && tokens[pos].type === "op" && (tokens[pos].value === "*" || tokens[pos].value === "/")) {
          const op = tokens[pos].value;
          pos += 1;
          const rightResult = evalRuntimeRight(() => parseUnary(d + 1, false));
          if (isFormulaErrorValue(left)) throw new Error(left);
          const ln = toArithmeticNumber(left);
          if (ln === null) throw new Error("#VALUE!");
          if (rightResult.err !== null) throw new Error(rightResult.err);
          if (isFormulaErrorValue(rightResult.value)) throw new Error(rightResult.value);
          const rn = toArithmeticNumber(rightResult.value);
          if (rn === null) throw new Error("#VALUE!");
          if (op === "/" && rn === 0) throw new Error("#DIV/0!");
          left = op === "*" ? ln * rn : ln / rn;
          lastExact = null;
          computedWithOp = true;
        }
        return left;
      };

      const parseUnary = (d: number, preserveEmpty = false): FormulaValue => {
        if (d > MAX_FORMULA_DEPTH) throw new Error("#ERROR!");
        if (pos < tokens.length && tokens[pos].type === "op" && (tokens[pos].value === "+" || tokens[pos].value === "-")) {
          const op = tokens[pos].value;
          pos += 1;
          const rawUnaryStart = pos;
          const operand = parseUnary(d + 1, false);
          if (isFormulaErrorValue(operand)) throw new Error(operand);
          const val = toArithmeticNumber(operand);
          if (val === null) throw new Error("#VALUE!");
          const rawNextVal = op === "-" ? -val : val;
          const nextVal = rawNextVal === 0 ? 0 : rawNextVal;
          const tok = tokens[rawUnaryStart];
          if (tok?.type === "num" && pos === rawUnaryStart + 1 && typeof operand === "number") {
            const signedRaw = `${op}${tok.raw}`;
            lastExact = String(nextVal) !== signedRaw && getExactNumericSourceText(signedRaw, nextVal) !== null
              ? signedRaw
              : null;
            computedWithOp = false;
          } else {
            lastExact = null;
            computedWithOp = true;
          }
          return nextVal;
        }
        return parsePrimary(d + 1, preserveEmpty);
      };

      const parseFunctionArgList = (fnName: string, d: number): FormulaValue => {
        if (d > MAX_FORMULA_DEPTH) throw new Error("#ERROR!");
        if (fnName === "IF") {
          // Upstream 243078.578606fbf8.js @25900 parses IF with arbitrary arg count and MissingArg.
          // Upstream 908223.3c5679e262.js @1152471 (ehvA.h): arity < 2 or > 3 returns #VALUE!.
          // Empty condition arg is MissingArg -> undefined -> VVgb.IF(undefined,1,2) -> false (0 !== 0).
          if (tokens[pos]?.type === "op" && tokens[pos].value === ")") {
            pos += 1;
            throw new Error("#VALUE!");
          }
          let condErr: string | null = null;
          let condTruthy = false;
          if (tokens[pos]?.type === "op" && tokens[pos].value === ",") {
            condTruthy = false;
          } else {
            const condStart = pos;
            const condResult = evalRuntimeRight(() => {
              const v = parseComparison(d + 1, true);
              if (isFormulaErrorValue(v)) throw new Error(v);
              return v;
            });
            if (condResult.err !== null) {
              condErr = condResult.err;
              pos = condStart;
              validateComparisonSyntax(d + 1);
            } else {
              const coerced = coerceIfCondition(condResult.value);
              if (typeof coerced === "string") {
                condErr = coerced;
              } else {
                condTruthy = coerced;
              }
            }
          }
          if (tokens[pos]?.type !== "op" || tokens[pos].value !== ",") {
            if (tokens[pos]?.type === "op" && tokens[pos].value === ")") {
              pos += 1;
              throw new Error("#VALUE!");
            }
            throw new Error("#ERROR!");
          }
          pos += 1;

          let trueResult: { value: FormulaValue; err: string | null } = { value: 0, err: null };
          let trueExact: string | null = null;
          let trueWithOp = false;
          if (tokens[pos]?.type === "op" && (tokens[pos].value === "," || tokens[pos].value === ")")) {
            trueResult = { value: 0, err: null };
          } else if (condErr === null && condTruthy) {
            lastExact = null;
            computedWithOp = false;
            const trueStart = pos;
            trueResult = evalRuntimeRight(() => parseComparison(d + 1));
            if (trueResult.err !== null) {
              pos = trueStart;
              validateComparisonSyntax(d + 1);
            }
            trueExact = lastExact;
            trueWithOp = computedWithOp;
          } else {
            validateComparisonSyntax(d + 1);
          }

          let falseResult: { value: FormulaValue; err: string | null } = { value: false, err: null };
          let falseExact: string | null = null;
          let falseWithOp = false;
          let hasExtraArg = false;
          if (tokens[pos]?.type === "op" && tokens[pos].value === ",") {
            pos += 1;
            if (tokens[pos]?.type === "op" && tokens[pos].value === ")") {
              falseResult = { value: 0, err: null };
            } else if (tokens[pos]?.type === "op" && tokens[pos].value === ",") {
              falseResult = { value: 0, err: null };
              hasExtraArg = true;
            } else if (condErr === null && !condTruthy) {
              lastExact = null;
              computedWithOp = false;
              const falseStart = pos;
              falseResult = evalRuntimeRight(() => parseComparison(d + 1));
              if (falseResult.err !== null) {
                pos = falseStart;
                validateComparisonSyntax(d + 1);
              }
              falseExact = lastExact;
              falseWithOp = computedWithOp;
            } else {
              validateComparisonSyntax(d + 1);
            }
            if (tokens[pos]?.type === "op" && tokens[pos].value === ",") {
              hasExtraArg = true;
              while (tokens[pos]?.type === "op" && tokens[pos].value === ",") {
                pos += 1;
                if (tokens[pos]?.type === "op" && (tokens[pos].value === "," || tokens[pos].value === ")")) {
                  continue;
                }
                validateComparisonSyntax(d + 1);
              }
            }
          }
          if (tokens[pos]?.type !== "op" || tokens[pos].value !== ")") throw new Error("#ERROR!");
          pos += 1;
          if (hasExtraArg) throw new Error("#VALUE!");
          if (condErr !== null) throw new Error(condErr);
          if (condTruthy) {
            if (trueResult.err !== null) throw new Error(trueResult.err);
            lastExact = trueExact;
            computedWithOp = trueWithOp;
            return trueResult.value;
          }
          if (falseResult.err !== null) throw new Error(falseResult.err);
          lastExact = falseExact;
          computedWithOp = falseWithOp;
          return falseResult.value;
        }

        const isCountA = fnName === "COUNTA";
        const isAggregate = (
          fnName === "SUM"
          || fnName === "AVERAGE"
          || fnName === "AVG"
          || fnName === "MIN"
          || fnName === "MAX"
          || fnName === "COUNT"
          || isCountA
        );
        const isScalarNumericFn = fnName === "ABS" || fnName === "ROUND";
        const aggregateNums: number[] = [];
        let countA = 0;
        let trailingMissingArg = false;
        const values: FormulaValue[] = [];
        let firstErr: string | null = null;
        const recordScalarArg = (v: FormulaValue): void => {
          if (isFormulaErrorValue(v)) {
            if (v === "#ERROR!") throw new Error("#ERROR!");
            if (firstErr === null) firstErr = v;
          } else if (isScalarNumericFn && toArithmeticNumber(v) === null && firstErr === null) {
            firstErr = "#VALUE!";
          }
          values.push(v);
        };
        const recordAggregateArg = (v: FormulaValue, isRef: boolean): void => {
          if (isCountA) {
            // Upstream IHdO.Y / IHdO.j (908223.3c5679e262.js): count every non-null value
            // including "", whitespace strings, booleans, 0, and runtime errors.
            if (v === "#LIMIT!") {
              if (firstErr === null) firstErr = "#LIMIT!";
              return;
            }
            if (v !== null && v !== undefined) countA += 1;
            return;
          }
          if (isFormulaErrorValue(v)) {
            if (firstErr === null) firstErr = v;
            return;
          }
          if (isRef) {
            if (typeof v === "number" && Number.isFinite(v)) aggregateNums.push(v);
            return;
          }
          if (typeof v === "number" && Number.isFinite(v)) {
            aggregateNums.push(v);
            return;
          }
          if (typeof v === "boolean") {
            aggregateNums.push(v ? 1 : 0);
            return;
          }
          if (typeof v === "string") {
            const parsed = parseDecimalNumberString(v);
            if (parsed !== null) {
              aggregateNums.push(parsed);
              return;
            }
            if (fnName !== "COUNT" && firstErr === null) firstErr = "#VALUE!";
          }
        };

        while (pos < tokens.length && !(tokens[pos].type === "op" && tokens[pos].value === ")")) {
          if (isAggregate && tokens[pos]?.type === "op" && tokens[pos].value === ",") {
            if (isCountA) countA += 1;
            pos += 1;
            trailingMissingArg = isCountA;
            continue;
          }
          trailingMissingArg = false;
          // Check range argument: [Sheet!]A1:B2
          const savePos = pos;
          let rangeSheet: SpreadsheetSheetRecord | undefined = targetSheet;
          const sheetTok = tokens[pos];
          if (sheetTok?.type === "sheet") {
            rangeSheet = lookupSheet(sheetTok.value);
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
            const startParsed = parseCellRef(startTok);
            const endParsed = parseCellRef(endTok);
            if (startParsed && endParsed) {
              pos += 3;
              if (!rangeSheet) {
                if (isCountA) countA += 1;
                else if (firstErr === null) firstErr = "#REF!";
                if (!isAggregate) values.push(null);
              } else if (isAggregate) {
                const rangeRes = evalRuntimeRight(() => {
                  const rangeVals = resolveRangeValues(rangeSheet, startTok, endTok, d + 1);
                  for (const rv of rangeVals) recordAggregateArg(rv, true);
                  return null;
                });
                if (rangeRes.err !== null) {
                  if (isCountA && rangeRes.err !== "#LIMIT!") countA += 1;
                  else if (firstErr === null) firstErr = rangeRes.err;
                }
              } else if (isScalarNumericFn && startParsed.canonical !== endParsed.canonical) {
                // Excel non-array scalar functions reject multi-cell ranges with #VALUE!.
                if (firstErr === null) firstErr = "#VALUE!";
                values.push(null);
              } else if (isScalarNumericFn) {
                recordScalarArg(resolveCell(rangeSheet, startParsed.canonical, d + 1));
              } else {
                const rangeRes = evalRuntimeRight(() => {
                  const rangeVals = resolveRangeValues(rangeSheet, startTok, endTok, d + 1);
                  for (const rv of rangeVals) recordScalarArg(rv);
                  return null;
                });
                if (rangeRes.err !== null && firstErr === null) firstErr = rangeRes.err;
              }
            } else {
              pos = savePos;
              const argRes = evalRuntimeRight(() => parseComparison(d + 1, true));
              if (argRes.err !== null) {
                pos = savePos;
                validateComparisonSyntax(d + 1);
              }
              if (isAggregate) {
                if (argRes.err !== null) {
                  if (isCountA && argRes.err !== "#LIMIT!") countA += 1;
                  else if (firstErr === null) firstErr = argRes.err;
                } else {
                  recordAggregateArg(argRes.value, false);
                }
              } else if (argRes.err !== null) {
                if (firstErr === null) firstErr = argRes.err;
                values.push(null);
              } else {
                recordScalarArg(argRes.value);
              }
            }
          } else {
            pos = savePos;
            const refSheetTok = tokens[pos];
            const refCellTok = refSheetTok?.type === "sheet" ? tokens[pos + 1] : refSheetTok;
            const afterRefTok = refSheetTok?.type === "sheet" ? tokens[pos + 2] : tokens[pos + 1];
            const isSingleRefArg = (
              isAggregate
              && refCellTok?.type === "ident"
              && refCellTok.value.toUpperCase() !== "TRUE"
              && refCellTok.value.toUpperCase() !== "FALSE"
              && afterRefTok?.type === "op"
              && (afterRefTok.value === "," || afterRefTok.value === ")")
              && (refSheetTok?.type === "sheet" || parseCellRef(refCellTok.value) !== null)
            );
            if (isSingleRefArg) {
              const target = refSheetTok?.type === "sheet"
                ? lookupSheet(refSheetTok.value)
                : targetSheet;
              const parsedRef = parseCellRef(refCellTok.value);
              pos += refSheetTok?.type === "sheet" ? 2 : 1;
              if (!target || !parsedRef) {
                if (isCountA) countA += 1;
                else if (firstErr === null) firstErr = "#REF!";
              } else {
                recordAggregateArg(resolveCell(target, parsedRef.canonical, d + 1), true);
              }
            } else {
              const argRes = evalRuntimeRight(() => parseComparison(d + 1, true));
              if (argRes.err !== null) {
                pos = savePos;
                validateComparisonSyntax(d + 1);
              }
              if (isAggregate) {
                if (argRes.err !== null) {
                  if (isCountA && argRes.err !== "#LIMIT!") countA += 1;
                  else if (firstErr === null) firstErr = argRes.err;
                } else {
                  recordAggregateArg(argRes.value, false);
                }
              } else if (argRes.err !== null) {
                if (firstErr === null) firstErr = argRes.err;
                values.push(null);
              } else {
                recordScalarArg(argRes.value);
              }
            }
          }
          if (tokens[pos]?.type === "op" && tokens[pos].value === ",") {
            pos += 1;
            if (isCountA) {
              trailingMissingArg = true;
            } else if (!isAggregate && tokens[pos]?.type === "op" && tokens[pos].value === ")") {
              throw new Error("#ERROR!");
            }
          } else {
            break;
          }
        }
        if (trailingMissingArg) countA += 1;
        if (tokens[pos]?.type !== "op" || tokens[pos].value !== ")") throw new Error("#ERROR!");
        pos += 1;

        lastExact = null;
        computedWithOp = true;
        if (isScalarNumericFn) {
          if (fnName === "ABS" && values.length !== 1) throw new Error("#ERROR!");
          if (fnName === "ROUND" && values.length !== 2) throw new Error("#ERROR!");
          if (firstErr !== null) throw new Error(firstErr);
          const num = toArithmeticNumber(values[0]);
          if (num === null) throw new Error("#VALUE!");
          if (fnName === "ABS") return Math.abs(num);
          const digits = toArithmeticNumber(values[1]);
          if (digits === null) throw new Error("#VALUE!");
          return roundExcelDecimal(num, digits);
        }
        if (firstErr !== null) throw new Error(firstErr);
        if (isAggregate) {
          if (isCountA) return countA;
          if (fnName === "SUM") return aggregateNums.reduce((a, b) => a + b, 0);
          if (fnName === "AVERAGE" || fnName === "AVG") {
            if (!aggregateNums.length) throw new Error("#DIV/0!");
            return aggregateNums.reduce((a, b) => a + b, 0) / aggregateNums.length;
          }
          if (fnName === "MIN") return aggregateNums.length ? Math.min(...aggregateNums) : 0;
          if (fnName === "MAX") return aggregateNums.length ? Math.max(...aggregateNums) : 0;
          if (fnName === "COUNT") return aggregateNums.length;
        }
        throw new Error("#NAME?");
      };

      const parsePrimary = (d: number, preserveEmpty = false): FormulaValue => {
        if (d > MAX_FORMULA_DEPTH) throw new Error("#ERROR!");
        const tok = tokens[pos];
        if (!tok) throw new Error("#ERROR!");
        if (tok.type === "num") {
          pos += 1;
          lastExact = String(tok.value) !== tok.raw ? tok.raw : null;
          computedWithOp = false;
          return tok.value;
        }
        if (tok.type === "err") {
          pos += 1;
          throw new Error(tok.value);
        }
        if (tok.type === "str") {
          pos += 1;
          lastExact = null;
          computedWithOp = false;
          return tok.value;
        }
        if (tok.type === "op" && tok.value === "(") {
          pos += 1;
          const val = parseComparison(d + 1, preserveEmpty);
          if (tokens[pos]?.type !== "op" || tokens[pos].value !== ")") throw new Error("#ERROR!");
          pos += 1;
          return val;
        }
        if (tok.type === "sheet") {
          const sheetRef = lookupSheet(tok.value);
          pos += 1;
          const cellTok = tokens[pos];
          if (!cellTok || cellTok.type !== "ident") throw new Error("#REF!");
          pos += 1;
          if (!sheetRef) throw new Error("#REF!");
          const parsed = parseCellRef(cellTok.value);
          if (!parsed) throw new Error("#REF!");
          const value = resolveCell(sheetRef, parsed.canonical, d + 1);
          lastExact = exactCache.get(`${sheetRef.id}!${parsed.canonical}`) ?? null;
          computedWithOp = false;
          return value === null ? (preserveEmpty ? null : 0) : value;
        }
        if (tok.type === "ident") {
          const upper = tok.value.toUpperCase();
          pos += 1;
          if (tokens[pos]?.type === "op" && tokens[pos].value === "(") {
            pos += 1;
            return parseFunctionArgList(upper, d + 1);
          }
          if (upper === "TRUE") {
            lastExact = null;
            computedWithOp = false;
            return true;
          }
          if (upper === "FALSE") {
            lastExact = null;
            computedWithOp = false;
            return false;
          }
          const parsed = parseCellRef(tok.value);
          if (parsed) {
            const value = resolveCell(targetSheet, parsed.canonical, d + 1);
            lastExact = exactCache.get(`${targetSheet.id}!${parsed.canonical}`) ?? null;
            computedWithOp = false;
            return value === null ? (preserveEmpty ? null : 0) : value;
          }
          throw new Error("#NAME?");
        }
        throw new Error("#ERROR!");
      };

      let out = parseComparison(depth + 1);
      if (pos !== tokens.length) throw new Error("#ERROR!");
      const candidateExact = getExactNumericSourceText(lastExact, out);
      if (
        computedWithOp
        && typeof out === "number"
        && Number.isFinite(out)
        && candidateExact === null
        && !Number.isInteger(out)
      ) {
        // Match Excel's 15-significant-digit floating-point precision (cleans 0.1+0.2 -> 0.3
        // without truncating small scientific-notation values like 1e-12+1e-12 -> 2e-12).
        out = Number(out.toPrecision(15));
      }
      cell.computed = out;
      const finalExact = getExactNumericSourceText(candidateExact, out);
      if (finalExact !== null) {
        cell.computedNumericText = finalExact;
      } else {
        delete cell.computedNumericText;
      }
      cache.set(cacheKey, out);
      exactCache.set(cacheKey, finalExact);
      return out;
    } catch (err) {
      const msg = err instanceof Error && err.message.startsWith("#") ? err.message : "#ERROR!";
      cell.computed = msg;
      delete cell.computedNumericText;
      cache.set(cacheKey, msg);
      exactCache.set(cacheKey, null);
      return msg;
    } finally {
      visiting.delete(cacheKey);
      lastExact = outerLastExact;
      computedWithOp = outerComputedWithOp;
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

export const MAX_CSV_IMPORT_COLS = 500;
export const MAX_CSV_IMPORT_CELLS = 100_000;

function makeImportError(message: string, code: "ERR_IMPORT_FAILED" | "ERR_IMPORT_LIMIT_EXCEEDED"): Error & { code: string } {
  const err = new Error(message) as Error & { code: string };
  err.code = code;
  return err;
}

function checkDelimitedWidth(detectedCols: number, maxColsLimit = MAX_CSV_IMPORT_COLS): void {
  if (detectedCols > maxColsLimit) {
    throw makeImportError(
      `Delimited file exceeds maximum supported column limit (${detectedCols} > ${maxColsLimit}).`,
      "ERR_IMPORT_LIMIT_EXCEEDED",
    );
  }
}

function checkDelimitedCellCount(count: number, maxCellsLimit = MAX_CSV_IMPORT_CELLS): void {
  if (count > maxCellsLimit) {
    throw makeImportError(
      `Delimited file exceeds maximum supported cell limit (${maxCellsLimit} cells).`,
      "ERR_IMPORT_LIMIT_EXCEEDED",
    );
  }
}

export function buildInitialSpreadsheetFromCsv(
  csvText: string,
  sheetName = "Sheet1",
  options?: { delimiter?: "," | "\t"; maxCols?: number; maxCells?: number; layout?: DelimitedLayout },
): SpreadsheetArtifactState {
  if (typeof csvText !== "string") {
    throw makeImportError("Delimited content must be a string.", "ERR_IMPORT_FAILED");
  }
  const delimiter = options?.delimiter ?? ",";
  const maxColsLimit = options?.maxCols ?? MAX_CSV_IMPORT_COLS;
  const maxCellsLimit = options?.maxCells ?? MAX_CSV_IMPORT_CELLS;
  let records: string[][];
  try {
    records = parseDelimitedRecords(csvText, delimiter, options?.layout, { strict: true });
  } catch (err) {
    if (err instanceof Error) {
      if (!("code" in err) || !(err as { code?: unknown }).code) {
        (err as Error & { code?: string }).code = "ERR_IMPORT_FAILED";
      }
      throw err;
    }
    throw makeImportError(String(err), "ERR_IMPORT_FAILED");
  }
  const detectedCols = records.reduce((max, rec) => Math.max(max, rec.length), 0);
  checkDelimitedWidth(detectedCols, maxColsLimit);

  const cells: Record<string, SpreadsheetCellRecord> = {};
  let importedCellCount = 0;
  for (let r = 0; r < records.length; r += 1) {
    const row = records[r];
    for (let c = 0; c < row.length; c += 1) {
      const raw = row[c];
      if (raw === "") continue;
      importedCellCount += 1;
      checkDelimitedCellCount(importedCellCount, maxCellsLimit);
      const canonical = `${columnIndexToLetters(c)}${r + 1}`;
      const trimmed = raw.trim();
      const isFormula = trimmed.startsWith("=");
      const record = options?.layout?.rows[r];
      if (record && isFormula && trimmed !== raw) {
        (record.formulaSources ??= new Map()).set(c, raw);
      }
      const asNum = !isFormula && trimmed !== "" && trimmed === raw ? parseDecimalNumberString(trimmed) : null;
      const isNumericLiteral = asNum !== null;
      const parsedValue = isFormula ? null : (isNumericLiteral ? asNum : raw);
      cells[canonical] = {
        ...(isNumericLiteral && String(asNum) !== trimmed ? { numericSourceText: trimmed } : {}),
        value: parsedValue,
        formula: isFormula ? trimmed : null,
        computed: isFormula ? null : parsedValue,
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

export function exportSheetToCsv(sheet: SpreadsheetSheetRecord, delimiter: "," | "\t" = ",", preserveFormulas = false): string {
  const layout = preserveFormulas ? delimitedLayouts.get(sheet) : undefined;
  const records = layout?.rows ?? [];
  const defaultEnding = records[0]?.ending || "\n";
  const finalEnding = records.at(-1)?.ending ?? (layout ? "" : defaultEnding);
  let height = records.length;
  let width = 0;
  const widths = new Map<number, number>();
  for (const key of Object.keys(sheet.cells)) {
    const parsed = parseCellRef(key);
    if (!parsed) continue;
    height = Math.max(height, parsed.row + 1);
    width = Math.max(width, parsed.col + 1);
    if (layout) widths.set(parsed.row, Math.max(widths.get(parsed.row) ?? 0, parsed.col + 1));
  }
  // A formula-preserving save must reopen in this editor. Value-only exports
  // are independent downloads and do not acknowledge a saved revision.
  if (preserveFormulas) checkDelimitedWidth(width);
  let savedCellCount = 0;
  const rows: string[] = [layout?.bom ? "\uFEFF" : ""];
  for (let r = 0; r < height; r += 1) {
    const record = records[r];
    const rowWidth = record ? Math.max(record.width, widths.get(r) ?? 0) : width;
    const cols: string[] = [];
    for (let c = 0; c < rowWidth; c += 1) {
      const ref = `${columnIndexToLetters(c)}${r + 1}`;
      const cell = sheet.cells[ref];
      const numericText = !cell?.formula
        ? getExactNumericSourceText(cell?.numericSourceText, cell?.value)
        : null;
      const computedText = cell?.formula
        ? getExactNumericSourceText(cell?.computedNumericText, cell?.computed)
        : numericText;
      const raw = preserveFormulas && cell?.formula
        ? record?.formulaSources?.get(c) ?? cell.formula
        : computedText ?? String(cell?.computed ?? cell?.value ?? "");
      if (preserveFormulas && raw !== "") checkDelimitedCellCount(++savedCellCount);
      const needsQuote = record?.quoted?.has(c) || raw.includes(delimiter) || raw.includes('"') || raw.includes("\n") || raw.includes("\r");
      const escaped = needsQuote ? `"${raw.replace(/"/g, '""')}"` : raw;
      cols.push(escaped);
    }
    rows.push(cols.join(delimiter), r === height - 1 ? finalEnding : record?.ending || defaultEnding);
  }
  return rows.join("");
}

// ---------------------------------------------------------------------------
// Isomorphic Browser OOXML (.xlsx / .pptx) ZIP Codec & Parsers (FE-004)
// ---------------------------------------------------------------------------

export function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const sub = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode(...sub);
  }
  return btoa(binary);
}

export function base64ToBytes(base64: string): Uint8Array {
  const binary = atob(base64.replace(/\s+/g, ""));
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) out[i] = binary.charCodeAt(i);
  return out;
}

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32Bytes(data: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < data.length; i += 1) {
    crc = CRC32_TABLE[(crc ^ data[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function escapeXmlText(text: unknown): string {
  return String(text ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function needsXmlSpacePreserve(text: unknown): boolean {
  return /^\s|\s$|[\r\n\t]| {2}/.test(String(text ?? ""));
}

function openATag(text: unknown): string {
  return needsXmlSpacePreserve(text) ? `<a:t xml:space="preserve">` : "<a:t>";
}

function openTTag(text: unknown): string {
  return needsXmlSpacePreserve(text) ? `<t xml:space="preserve">` : "<t>";
}

function normalizeHexRgb(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.toLowerCase() === "transparent" || trimmed.toLowerCase() === "none") return null;
  const hexMatch = trimmed.match(/^#([0-9a-fA-F]{3}|[0-9a-fA-F]{4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/);
  if (hexMatch) {
    const body = hexMatch[1];
    if (body.length === 3 || body.length === 4) {
      return `${body[0]}${body[0]}${body[1]}${body[1]}${body[2]}${body[2]}`.toUpperCase();
    }
    return body.slice(0, 6).toUpperCase();
  }
  const rgbMatch = trimmed.match(/^rgba?\(\s*([0-9.]+)\s*,\s*([0-9.]+)\s*,\s*([0-9.]+)/i);
  if (rgbMatch) {
    const parts = [rgbMatch[1], rgbMatch[2], rgbMatch[3]].map((v) => {
      const n = Math.max(0, Math.min(255, Math.round(Number(v))));
      return n.toString(16).padStart(2, "0").toUpperCase();
    });
    return parts.join("");
  }
  return null;
}

function mapPresentationPresetGeom(shapeName: unknown): string {
  const s = String(shapeName || "rect").trim().toLowerCase();
  if (s === "ellipse" || s === "oval" || s === "circle") return "ellipse";
  if (s === "rounded" || s === "roundrect" || s === "roundedrect") return "roundRect";
  if (s === "callout") return "wedgeRoundRectCallout";
  if (s === "triangle") return "triangle";
  if (s === "diamond") return "diamond";
  if (s === "arrow" || s === "rightarrow") return "rightArrow";
  return "rect";
}

function mapOoxmlGeomToShape(prst: string): SlideElementRecord["shape"] {
  const p = String(prst || "rect").trim().toLowerCase();
  if (p === "ellipse" || p === "oval") return "ellipse";
  if (p === "roundrect") return "rounded";
  if (p.includes("callout")) return "callout";
  return "rect";
}

function buildPptxTextBodyXml(
  el: SlideElementRecord,
  rawText: string,
  { defaultColor = "1F2328", defaultFontSizePt = 18 }: { defaultColor?: string; defaultFontSizePt?: number } = {},
): string {
  const lines = rawText.split(/\r?\n/);
  const fontSizePt = Number.isFinite(Number(el.fontSize)) && Number(el.fontSize) > 0
    ? Math.min(200, Math.max(6, Number(el.fontSize)))
    : defaultFontSizePt;
  const sz = Math.round(fontSizePt * 100);
  const rgb = normalizeHexRgb(el.color) || defaultColor;
  const rPrAttrs = [`lang="en-US"`, `sz="${sz}"`, `dirty="0"`];
  const ext = el as SlideElementRecord & {
    bold?: boolean;
    italic?: boolean;
    underline?: boolean;
    align?: string;
    textAlign?: string;
    fontFamily?: string;
  };
  if (ext.bold) rPrAttrs.push(`b="1"`);
  if (ext.italic) rPrAttrs.push(`i="1"`);
  if (ext.underline) rPrAttrs.push(`u="sng"`);
  const alignMap: Record<string, string> = { left: "l", center: "ctr", right: "r", justify: "just" };
  const algn = alignMap[String(ext.align || ext.textAlign || "").trim().toLowerCase()] || "";
  const pPrXml = algn ? `<a:pPr algn="${algn}"/>` : "";
  const fontFamilyXml = typeof ext.fontFamily === "string" && ext.fontFamily.trim()
    ? `<a:latin typeface="${escapeXmlText(ext.fontFamily.trim().slice(0, 64))}"/>`
    : "";
  const paragraphs = lines.map((line) => (
    `<a:p>${pPrXml}<a:r><a:rPr ${rPrAttrs.join(" ")}><a:solidFill><a:srgbClr val="${rgb}"/></a:solidFill>${fontFamilyXml}</a:rPr>${openATag(line)}${escapeXmlText(line)}</a:t></a:r></a:p>`
  )).join("");
  return `<p:txBody><a:bodyPr wrap="square"/><a:lstStyle/>${paragraphs}</p:txBody>`;
}

function escapeHtmlText(text: unknown): string {
  return String(text ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function isSafeHttpImageUrl(rawSrc: unknown): boolean {
  if (typeof rawSrc !== "string") return false;
  try {
    const parsed = new URL(rawSrc.trim());
    return parsed.protocol === "https:" || parsed.protocol === "http:";
  } catch {
    return false;
  }
}

function isSafeImageDataUrl(rawSrc: unknown): boolean {
  if (typeof rawSrc !== "string") return false;
  return /^data:image\/([a-zA-Z0-9.+-]+);base64,([\s\S]+)$/.test(rawSrc.trim());
}

/** Mirrors `desktop/artifact-session-host.js:compareClock`. */
function compareClock(nextClock: number, nextActor: string, prevClock: number, prevActor: string): boolean {
  if (nextClock !== prevClock) return nextClock > prevClock;
  return String(nextActor || "") >= String(prevActor || "");
}

function decodeXmlText(text: string): string {
  return String(text ?? "")
    .replace(/&#x([0-9a-fA-F]+);/g, (_m, hex) => {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) ? String.fromCodePoint(code) : "";
    })
    .replace(/&#(\d+);/g, (_m, dec) => {
      const code = Number.parseInt(dec, 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : "";
    })
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

function parseXmlAttributes(attrSource: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const re = /([A-Za-z0-9_:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(attrSource || "")) !== null) {
    attrs[m[1]] = decodeXmlText(m[2] !== undefined ? m[2] : m[3]);
  }
  return attrs;
}

function resolveZipPath(basePart: string, target: string): string {
  const clean = String(target || "").replace(/\\/g, "/");
  if (!clean) return "";
  if (clean.startsWith("/")) return clean.replace(/^\/+/, "");
  const baseDir = basePart.includes("/") ? basePart.slice(0, basePart.lastIndexOf("/") + 1) : "";
  const out: string[] = [];
  for (const seg of `${baseDir}${clean}`.split("/")) {
    if (!seg || seg === ".") continue;
    if (seg === "..") out.pop();
    else out.push(seg);
  }
  return out.join("/");
}

function parseZipRelationships(xml: string): Map<string, { target: string; type: string }> {
  const map = new Map<string, { target: string; type: string }>();
  const re = /<Relationship\b([^>]*)\/?>/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(xml || "")) !== null) {
    const attrs = parseXmlAttributes(m[1]);
    if (attrs.Id && attrs.Target) {
      map.set(attrs.Id, { target: attrs.Target, type: attrs.Type || "" });
    }
  }
  return map;
}

async function inflateRawBytes(compressed: Uint8Array): Promise<Uint8Array> {
  if (typeof DecompressionStream === "undefined") {
    throw new Error("Deflate decompression is unavailable in this environment.");
  }
  // Codex 204914.36992a353d.js, decompressDeflateRaw. Chromium can block writes until the reader starts.
  const input = new ReadableStream({
    start(controller) {
      controller.enqueue(compressed);
      controller.close();
    },
  });
  const output = input.pipeThrough(new DecompressionStream("deflate-raw"));
  return new Uint8Array(await new Response(output).arrayBuffer());
}

export async function readZipEntriesBrowser(bytes: Uint8Array): Promise<Map<string, Uint8Array>> {
  if (bytes.byteLength < 22) {
    throw new Error("Invalid Office archive: file is too small to be a ZIP package.");
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const searchStart = Math.max(0, bytes.byteLength - 65557);
  let eocdOffset = -1;
  for (let i = bytes.byteLength - 22; i >= searchStart; i -= 1) {
    if (view.getUint32(i, true) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) {
    throw new Error("Invalid Office archive: missing ZIP central directory.");
  }
  const totalEntries = view.getUint16(eocdOffset + 10, true);
  const cdSize = view.getUint32(eocdOffset + 12, true);
  const cdOffset = view.getUint32(eocdOffset + 16, true);
  if (totalEntries > 2048 || cdOffset + cdSize > bytes.byteLength) {
    throw new Error("Corrupted or oversized ZIP central directory.");
  }

  const decoder = new TextDecoder("utf-8");
  const entries = new Map<string, Uint8Array>();
  let offset = cdOffset;
  let totalUncompressed = 0;

  for (let i = 0; i < totalEntries; i += 1) {
    if (offset + 46 > bytes.byteLength || view.getUint32(offset, true) !== 0x02014b50) {
      throw new Error("Corrupted ZIP central directory entry.");
    }
    const method = view.getUint16(offset + 10, true);
    const compressedSize = view.getUint32(offset + 20, true);
    const uncompressedSize = view.getUint32(offset + 24, true);
    const nameLen = view.getUint16(offset + 28, true);
    const extraLen = view.getUint16(offset + 30, true);
    const commentLen = view.getUint16(offset + 32, true);
    const localOffset = view.getUint32(offset + 42, true);
    const rawName = decoder.decode(bytes.subarray(offset + 46, offset + 46 + nameLen));
    const normName = rawName.replace(/\\/g, "/").replace(/^\/+/, "");
    offset += 46 + nameLen + extraLen + commentLen;

    if (!normName || normName.endsWith("/") || normName.includes("..")) continue;
    if (uncompressedSize > 16 * 1024 * 1024) {
      throw new Error(`Archive entry '${normName}' exceeds size limit.`);
    }
    if (localOffset + 30 > bytes.byteLength || view.getUint32(localOffset, true) !== 0x04034b50) {
      throw new Error(`Corrupted ZIP local header for '${normName}'.`);
    }
    const localNameLen = view.getUint16(localOffset + 26, true);
    const localExtraLen = view.getUint16(localOffset + 28, true);
    const dataStart = localOffset + 30 + localNameLen + localExtraLen;
    const dataEnd = dataStart + compressedSize;
    if (dataEnd > bytes.byteLength) {
      throw new Error(`Truncated ZIP entry '${normName}'.`);
    }
    const slice = bytes.subarray(dataStart, dataEnd);
    const payload = method === 0
      ? slice.slice()
      : method === 8
        ? await inflateRawBytes(slice)
        : (() => { throw new Error(`Unsupported ZIP compression method ${method}.`); })();
    totalUncompressed += payload.byteLength;
    if (totalUncompressed > 64 * 1024 * 1024) {
      throw new Error("Archive uncompressed size exceeds safety budget.");
    }
    entries.set(normName, payload);
  }
  return entries;
}

export function buildStoredZipBytes(entries: Array<{ name: string; data: Uint8Array }>): Uint8Array {
  const encoder = new TextEncoder();
  const localParts: Uint8Array[] = [];
  const centralParts: Uint8Array[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBytes = encoder.encode(entry.name);
    const data = entry.data;
    const crc = crc32Bytes(data);

    const localHeader = new Uint8Array(30 + nameBytes.length);
    const lv = new DataView(localHeader.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true);
    lv.setUint16(6, 0x0800, true);
    lv.setUint16(8, 0, true);
    lv.setUint32(14, crc, true);
    lv.setUint32(18, data.length, true);
    lv.setUint32(22, data.length, true);
    lv.setUint16(26, nameBytes.length, true);
    localHeader.set(nameBytes, 30);
    localParts.push(localHeader, data);

    const centralHeader = new Uint8Array(46 + nameBytes.length);
    const cv = new DataView(centralHeader.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint16(8, 0x0800, true);
    cv.setUint16(10, 0, true);
    cv.setUint32(16, crc, true);
    cv.setUint32(20, data.length, true);
    cv.setUint32(24, data.length, true);
    cv.setUint16(28, nameBytes.length, true);
    cv.setUint32(42, offset, true);
    centralHeader.set(nameBytes, 46);
    centralParts.push(centralHeader);

    offset += localHeader.length + data.length;
  }

  const centralSize = centralParts.reduce((sum, p) => sum + p.length, 0);
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, entries.length, true);
  ev.setUint16(10, entries.length, true);
  ev.setUint32(12, centralSize, true);
  ev.setUint32(16, offset, true);

  const totalLen = offset + centralSize + eocd.length;
  const out = new Uint8Array(totalLen);
  let cursor = 0;
  for (const part of [...localParts, ...centralParts, eocd]) {
    out.set(part, cursor);
    cursor += part.length;
  }
  return out;
}

function guessMimeFromMediaPath(entryPath: string): string {
  const lower = entryPath.toLowerCase();
  if (lower.endsWith(".jpg") || lower.endsWith(".jpeg")) return "image/jpeg";
  if (lower.endsWith(".gif")) return "image/gif";
  if (lower.endsWith(".webp")) return "image/webp";
  if (lower.endsWith(".svg")) return "image/svg+xml";
  return "image/png";
}

function parseBrowserChartXml(xml: string, fallbackId: string): {
  id: string;
  type: ArtifactChartType;
  title: string;
  series: Array<{ label: string; value: number }>;
} {
  let type: ArtifactChartType = "bar";
  if (/<c:barChart\b/i.test(xml) && /<c:lineChart\b/i.test(xml)) type = "combo";
  else if (/<c:pieChart\b/i.test(xml)) type = "pie";
  else if (/<c:scatterChart\b/i.test(xml)) type = "scatter";
  else if (/<c:lineChart\b/i.test(xml)) type = "line";
  else if (/<c:areaChart\b/i.test(xml)) type = "area";
  else if (/<c:barDir\b[^>]*val="bar"/i.test(xml)) type = "funnel";
  else if (/<c:gapWidth\b[^>]*val="0"/i.test(xml)) type = "histogram";

  let title = "";
  const titleBlock = (xml.match(/<c:title\b[\s\S]*?<\/c:title>/i) || [])[0] || "";
  if (titleBlock) {
    const parts: string[] = [];
    const tRe = /<a:t(?:\s[^>]*)?(?<!\/)>([\s\S]*?)<\/a:t>/g;
    let tm: RegExpExecArray | null;
    while ((tm = tRe.exec(titleBlock)) !== null) parts.push(decodeXmlText(tm[1]));
    title = parts.join("");
  }

  const readPts = (block: string): string[] => {
    const pts: Array<{ idx: number; val: string }> = [];
    const re = /<c:pt\b[^>]*idx="(\d+)"[^>]*>[\s\S]*?<c:v>([\s\S]*?)<\/c:v>[\s\S]*?<\/c:pt>/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(block)) !== null) {
      pts.push({ idx: Number.parseInt(m[1], 10), val: decodeXmlText(m[2]) });
    }
    pts.sort((a, b) => a.idx - b.idx);
    return pts.map((p) => p.val);
  };

  const firstSer = (xml.match(/<c:ser\b[\s\S]*?<\/c:ser>/) || [])[0] || "";
  const cats = readPts((firstSer.match(/<c:cat\b[\s\S]*?<\/c:cat>/) || [])[0] || "");
  const vals = readPts((firstSer.match(/<c:val\b[\s\S]*?<\/c:val>/) || [])[0] || "");
  const len = Math.max(cats.length, vals.length);
  const series: Array<{ label: string; value: number }> = [];
  for (let i = 0; i < len; i += 1) {
    series.push({ label: cats[i] || `Item ${i + 1}`, value: Number(vals[i]) || 0 });
  }
  return { id: fallbackId, type, title, series };
}

export async function parseXlsxBytesToState(bytes: Uint8Array): Promise<SpreadsheetArtifactState> {
  const entries = await readZipEntriesBrowser(bytes);
  const decoder = new TextDecoder("utf-8");
  const workbookBytes = entries.get("xl/workbook.xml");
  if (!workbookBytes) throw new Error("Invalid XLSX file: missing xl/workbook.xml.");
  const workbookXml = decoder.decode(workbookBytes);
  const wbRels = parseZipRelationships(entries.get("xl/_rels/workbook.xml.rels") ? decoder.decode(entries.get("xl/_rels/workbook.xml.rels")!) : "");

  const sharedStrings: string[] = [];
  const sstBytes = entries.get("xl/sharedStrings.xml");
  if (sstBytes) {
    const sstXml = decoder.decode(sstBytes);
    const siRe = /<si(?:\s[^>]*)?\/>|<si(?:\s[^>]*)?(?<!\/)>([\s\S]*?)<\/si>/g;
    let sm: RegExpExecArray | null;
    while ((sm = siRe.exec(sstXml)) !== null) {
      const siBody = (sm[1] || "").replace(/<rPh(?:\s[^>]*)?\/>|<rPh(?:\s[^>]*)?(?<!\/)>[\s\S]*?<\/rPh>/g, "");
      const parts: string[] = [];
      const tRe = /<t(?:\s[^>]*)?(?<!\/)>([\s\S]*?)<\/t>/g;
      let tm: RegExpExecArray | null;
      while ((tm = tRe.exec(siBody)) !== null) parts.push(decodeXmlText(tm[1]));
      sharedStrings.push(parts.join(""));
    }
  }

  // Minimal styles mapping
  const styleByIdx: Array<Record<string, unknown> | null> = [];
  const stylesBytes = entries.get("xl/styles.xml");
  if (stylesBytes) {
    const sXml = decoder.decode(stylesBytes);
    const numFmts = new Map<number, string>([[9, "percent"], [10, "percent"], [44, "currency"]]);
    let m: RegExpExecArray | null;
    const nfRe = /<numFmt\b([^>]*)\/?>/g;
    while ((m = nfRe.exec(sXml)) !== null) {
      const a = parseXmlAttributes(m[1]);
      const id = Number.parseInt(a.numFmtId, 10);
      if (Number.isInteger(id) && a.formatCode) {
        if (a.formatCode.includes("%")) numFmts.set(id, "percent");
        else if (a.formatCode.includes("$")) numFmts.set(id, "currency");
      }
    }
    const fonts: Array<Record<string, unknown>> = [];
    const fontsBlock = (sXml.match(/<fonts\b[^>]*>([\s\S]*?)<\/fonts>/) || [])[1] || "";
    const fontRe = /<font\b[^>]*>([\s\S]*?)<\/font>/g;
    while ((m = fontRe.exec(fontsBlock)) !== null) {
      const inner = m[1];
      const f: Record<string, unknown> = {};
      if (/<b(?:\s*\/|\s+val="(?:1|true)"\s*\/)?>/i.test(inner)) f.bold = true;
      if (/<i(?:\s*\/|\s+val="(?:1|true)"\s*\/)?>/i.test(inner)) f.italic = true;
      const cMatch = inner.match(/<color\b[^>]*rgb="([0-9A-Fa-f]{6,8})"/);
      if (cMatch) f.color = `#${cMatch[1].slice(-6).toUpperCase()}`;
      fonts.push(f);
    }
    const fills: Array<Record<string, unknown>> = [];
    const fillsBlock = (sXml.match(/<fills\b[^>]*>([\s\S]*?)<\/fills>/) || [])[1] || "";
    const fillRe = /<fill\b[^>]*>([\s\S]*?)<\/fill>/g;
    while ((m = fillRe.exec(fillsBlock)) !== null) {
      const fgMatch = /patternType="solid"/i.test(m[1]) ? m[1].match(/<fgColor\b[^>]*rgb="([0-9A-Fa-f]{6,8})"/) : null;
      fills.push(fgMatch ? { background: `#${fgMatch[1].slice(-6).toUpperCase()}` } : {});
    }
    const xfsBlock = (sXml.match(/<cellXfs\b[^>]*>([\s\S]*?)<\/cellXfs>/) || [])[1] || "";
    const xfRe = /<xf\b([^>]*)(?:\/>|>([\s\S]*?)<\/xf>)/g;
    while ((m = xfRe.exec(xfsBlock)) !== null) {
      const a = parseXmlAttributes(m[1]);
      const st: Record<string, unknown> = {};
      const nfId = Number.parseInt(a.numFmtId || "0", 10);
      if (numFmts.has(nfId)) st.numberFormat = numFmts.get(nfId);
      Object.assign(st, fonts[Number.parseInt(a.fontId || "0", 10)] || {});
      Object.assign(st, fills[Number.parseInt(a.fillId || "0", 10)] || {});
      const alignMatch = (m[2] || "").match(/<alignment\b([^>]*)\/?>/);
      if (alignMatch) {
        const aa = parseXmlAttributes(alignMatch[1]);
        if (aa.horizontal) st.align = aa.horizontal;
      }
      styleByIdx.push(Object.keys(st).length > 0 ? st : null);
    }
  }

  const sheets: SpreadsheetSheetRecord[] = [];
  const sheetRe = /<sheet\b([^>]*)\/?>/g;
  let sm: RegExpExecArray | null;
  let idx = 0;
  while ((sm = sheetRe.exec(workbookXml)) !== null) {
    idx += 1;
    const attrs = parseXmlAttributes(sm[1]);
    const sheetName = attrs.name || `Sheet${idx}`;
    const rel = wbRels.get(attrs["r:id"] || attrs.id || "");
    const sheetPath = rel ? resolveZipPath("xl/workbook.xml", rel.target) : `xl/worksheets/sheet${idx}.xml`;
    const sheetBytes = entries.get(sheetPath);
    const cells: Record<string, SpreadsheetCellRecord> = {};
    const charts: SpreadsheetChartRecord[] = [];
    const objects: SpreadsheetObjectRecord[] = [];

    if (!sheetBytes?.length) throw new Error(`Invalid XLSX file: missing or empty ${sheetPath}.`);
    {
      const sheetXml = decoder.decode(sheetBytes);
      const cellRe = /<c\b([^>]*)(?:\/>|>([\s\S]*?)<\/c>)/g;
      let cm: RegExpExecArray | null;
      while ((cm = cellRe.exec(sheetXml)) !== null) {
        const ca = parseXmlAttributes(cm[1]);
        const ref = parseCellRef(ca.r || "")?.canonical;
        if (!ref) continue;
        const body = cm[2] || "";
        const styleIdx = ca.s !== undefined ? Number.parseInt(ca.s, 10) : 0;
        const style = styleIdx > 0 && styleIdx < styleByIdx.length ? (styleByIdx[styleIdx] as SpreadsheetCellRecord["style"]) : null;
        const fMatch = body.match(/<f(?:\s[^>]*)?>([\s\S]*?)<\/f>/);
        const rawFormula = fMatch ? decodeXmlText(fMatch[1]).trim() : "";
        const formula = rawFormula ? (rawFormula.startsWith("=") ? rawFormula : `=${rawFormula}`) : null;
        const vMatch = body.match(/<v(?:\s[^>]*)?>([\s\S]*?)<\/v>/);
        const rawV = vMatch ? decodeXmlText(vMatch[1]) : null;
        let value: string | number | boolean | null = null;
        let numericSourceText: string | null = null;
        let isError = false;
        if (ca.t === "s" && rawV !== null) {
          value = sharedStrings[Number.parseInt(rawV, 10)] ?? "";
        } else if (ca.t === "inlineStr") {
          const isBody = body.replace(/<rPh(?:\s[^>]*)?\/>|<rPh(?:\s[^>]*)?(?<!\/)>[\s\S]*?<\/rPh>/g, "");
          const parts: string[] = [];
          const tRe = /<t(?:\s[^>]*)?(?<!\/)>([\s\S]*?)<\/t>/g;
          let tm: RegExpExecArray | null;
          while ((tm = tRe.exec(isBody)) !== null) parts.push(decodeXmlText(tm[1]));
          value = parts.join("");
        } else if (ca.t === "b" && rawV !== null) {
          value = rawV === "1" || rawV.toLowerCase() === "true";
        } else if (ca.t === "str" || ca.t === "e") {
          value = rawV ?? "";
          if (!formula && ca.t === "e" && OOXML_ERROR_VALUES.has(value)) isError = true;
        } else if (rawV !== null && rawV !== "") {
          const asNum = parseDecimalNumberString(rawV);
          if (asNum !== null) {
            value = asNum;
            if (rawV !== String(asNum)) numericSourceText = rawV;
          } else {
            value = rawV;
          }
        }
        if (formula || value !== null || style) {
          const cellRecord: SpreadsheetCellRecord = {
            ...(numericSourceText !== null && !formula ? { numericSourceText } : {}),
            ...(isError ? { isError: true } : {}),
            value: formula ? null : value,
            formula,
            computed: value,
            style,
          };
          cells[ref] = cellRecord;
        }
      }

      const sheetRelsPath = sheetPath.replace(/\/([^/]+)$/, "/_rels/$1.rels");
      const sheetRels = parseZipRelationships(entries.get(sheetRelsPath) ? decoder.decode(entries.get(sheetRelsPath)!) : "");
      for (const sRel of sheetRels.values()) {
        if (!sRel.type.includes("/drawing")) continue;
        const drawingPath = resolveZipPath(sheetPath, sRel.target);
        const drawingBytes = entries.get(drawingPath);
        if (!drawingBytes) continue;
        const drawingXml = decoder.decode(drawingBytes);
        const dRelsPath = drawingPath.replace(/\/([^/]+)$/, "/_rels/$1.rels");
        const dRels = parseZipRelationships(entries.get(dRelsPath) ? decoder.decode(entries.get(dRelsPath)!) : "");
        const chartRefRe = /<c:chart\b[^>]*r:id="([^"]+)"/g;
        let crm: RegExpExecArray | null;
        let cSeq = 0;
        while ((crm = chartRefRe.exec(drawingXml)) !== null) {
          cSeq += 1;
          const cRel = dRels.get(crm[1]);
          if (!cRel) continue;
          const cPath = resolveZipPath(drawingPath, cRel.target);
          const cBytes = entries.get(cPath);
          if (!cBytes) continue;
          const parsed = parseBrowserChartXml(decoder.decode(cBytes), `chart-${idx}-${cSeq}`);
          charts.push({
            id: parsed.id,
            type: parsed.type,
            title: parsed.title,
            dataRange: "",
            series: parsed.series,
            position: { x: 0, y: 0, width: 420, height: 240 },
            options: {},
          });
        }
      }
    }
    sheets.push({ id: `sheet-${idx}`, name: sheetName, cells, charts, objects });
  }

  if (sheets.length === 0) throw new Error("Invalid XLSX file: workbook contains no sheets.");
  const state: SpreadsheetArtifactState = { activeSheetId: sheets[0].id, sheets };
  evaluateWorkbookFormulas(state);
  return state;
}

function parseDrawingBorderFromXml(spPrXml: string): SlideElementBorder | null {
  const lnMatch = (spPrXml || "").match(/<a:ln\b([^>]*)>([\s\S]*?)<\/a:ln>/);
  if (!lnMatch) return null;
  const lnAttrs = parseXmlAttributes(lnMatch[1]);
  const lnBody = lnMatch[2] || "";
  if (/<a:noFill\s*\/>/i.test(lnBody)) return null;
  const EMU_PER_PX = 9525;
  const widthEmu = Number(lnAttrs.w || EMU_PER_PX);
  const width = Math.max(1, Math.round((widthEmu / EMU_PER_PX) * 10) / 10);
  const colorMatch = lnBody.match(/<a:srgbClr\b[^>]*val="([0-9A-Fa-f]{6})"/);
  const color = colorMatch ? `#${colorMatch[1]}` : "#000000";
  let style: SlideElementBorder["style"] = "solid";
  if (lnAttrs.cmpd === "dbl") style = "double";
  else if (/<a:prstDash\b[^>]*val="(?:dash|lgDash|sysDash)"/i.test(lnBody)) style = "dashed";
  else if (/<a:prstDash\b[^>]*val="(?:dot|sysDot)"/i.test(lnBody)) style = "dotted";
  return { style, color, width };
}

export async function parsePptxBytesToState(bytes: Uint8Array): Promise<PresentationArtifactState> {
  const entries = await readZipEntriesBrowser(bytes);
  const decoder = new TextDecoder("utf-8");
  const presBytes = entries.get("ppt/presentation.xml");
  if (!presBytes) throw new Error("Invalid PPTX file: missing ppt/presentation.xml.");
  const presXml = decoder.decode(presBytes);
  const presRels = parseZipRelationships(entries.get("ppt/_rels/presentation.xml.rels") ? decoder.decode(entries.get("ppt/_rels/presentation.xml.rels")!) : "");

  const EMU_PER_PX = 9525;
  let aspectRatio = "16:9";
  let emuScale = 1 / EMU_PER_PX;
  const sldSzMatch = presXml.match(/<p:sldSz\b([^>]*)\/?>/);
  if (sldSzMatch) {
    const sz = parseXmlAttributes(sldSzMatch[1]);
    const cx = Number(sz.cx || 9144000);
    const cy = Number(sz.cy || 5143500);
    const ratio = cx / Math.max(1, cy);
    if (Math.abs(ratio - 4 / 3) < 0.08 || sz.type === "screen4x3") aspectRatio = "4:3";
    else if (Math.abs(ratio - 16 / 10) < 0.08 || sz.type === "screen16x10") aspectRatio = "16:10";
    else aspectRatio = "16:9";
    if (cx > 9_600_000) emuScale = 800 / cx;
  }

  const slideTargets: string[] = [];
  const sldIdRe = /<p:sldId\b([^>]*)\/?>/g;
  let sidm: RegExpExecArray | null;
  while ((sidm = sldIdRe.exec(presXml)) !== null) {
    const a = parseXmlAttributes(sidm[1]);
    const rel = presRels.get(a["r:id"] || a.id || "");
    if (!rel) throw new Error("Invalid PPTX file: unresolved slide relationship.");
    slideTargets.push(resolveZipPath("ppt/presentation.xml", rel.target));
  }

  const slides: PresentationSlideRecord[] = [];
  slideTargets.forEach((slidePath, idx) => {
    const sBytes = entries.get(slidePath);
    if (!sBytes?.length) throw new Error(`Invalid PPTX file: missing or empty ${slidePath}.`);
    const sXml = decoder.decode(sBytes);
    const sRelsPath = slidePath.replace(/\/([^/]+)$/, "/_rels/$1.rels");
    const sRels = parseZipRelationships(entries.get(sRelsPath) ? decoder.decode(entries.get(sRelsPath)!) : "");

    let background = "#ffffff";
    const bgMatch = sXml.match(/<p:bg\b[\s\S]*?<\/p:bg>/);
    if (bgMatch) {
      const solid = bgMatch[0].match(/<a:solidFill>[\s\S]*?<a:srgbClr\b[^>]*val="([0-9A-Fa-f]{6})"/);
      if (solid) background = `#${solid[1].toLowerCase()}`;
    }

    let speakerNotes = "";
    for (const rel of sRels.values()) {
      if (!rel.type.includes("/notesSlide")) continue;
      const nPath = resolveZipPath(slidePath, rel.target);
      const nBytes = entries.get(nPath);
      if (nBytes) {
        const nXml = decoder.decode(nBytes);
        let notesSourceXml = nXml;
        const bodySpRe = /<p:sp(?:\s[^>]*)?(?<!\/)>[\s\S]*?<\/p:sp>/g;
        let bsm: RegExpExecArray | null;
        while ((bsm = bodySpRe.exec(nXml)) !== null) {
          if (/<p:ph\b[^>]*\btype="body"/.test(bsm[0])) {
            const txMatch = bsm[0].match(/<p:txBody\b[\s\S]*?<\/p:txBody>/);
            if (txMatch) {
              notesSourceXml = txMatch[0];
              break;
            }
          }
        }
        const pTexts: string[] = [];
        const pRe = /<a:p(?:\s[^>]*)?\/>|<a:p(?:\s[^>]*)?(?<!\/)>[\s\S]*?<\/a:p>/g;
        let pm: RegExpExecArray | null;
        while ((pm = pRe.exec(notesSourceXml)) !== null) {
          const runs: string[] = [];
          const tRe = /<a:t(?:\s[^>]*)?(?<!\/)>([\s\S]*?)<\/a:t>/g;
          let tm: RegExpExecArray | null;
          while ((tm = tRe.exec(pm[0])) !== null) runs.push(decodeXmlText(tm[1]));
          pTexts.push(runs.join(""));
        }
        speakerNotes = pTexts.join("\n");
      }
      break;
    }

    const elements: SlideElementRecord[] = [];
    const spTree = (sXml.match(/<p:spTree\b[\s\S]*?<\/p:spTree>/) || [])[0] || sXml;
    const elRe = /<(p:sp|p:pic|p:graphicFrame)\b[\s\S]*?<\/\1>/g;
    let em: RegExpExecArray | null;
    let seq = 0;
    while ((em = elRe.exec(spTree)) !== null) {
      seq += 1;
      const tag = em[1];
      const block = em[0];
      const xfrmBody = (block.match(/<(?:a|p):xfrm\b[^>]*>([\s\S]*?)<\/(?:a|p):xfrm>/) || [])[1] || "";
      const off = parseXmlAttributes((xfrmBody.match(/<a:off\b([^>]*)\/?>/) || [])[1] || "");
      const ext = parseXmlAttributes((xfrmBody.match(/<a:ext\b([^>]*)\/?>/) || [])[1] || "");
      const x = Math.round((Number(off.x) || 0) * emuScale);
      const y = Math.round((Number(off.y) || 0) * emuScale);
      const width = Math.max(20, Math.round((Number(ext.cx) || 320 * EMU_PER_PX) * emuScale));
      const height = Math.max(20, Math.round((Number(ext.cy) || 120 * EMU_PER_PX) * emuScale));
      const cNv = parseXmlAttributes((block.match(/<p:cNvPr\b([^>]*)\/?>/) || [])[1] || "");
      const elId = cNv.name || `el-${idx + 1}-${seq}`;

      if (tag === "p:pic") {
        const blip = parseXmlAttributes((block.match(/<a:blip\b([^>]*)\/?>/) || [])[1] || "");
        let src = "";
        if (blip["r:embed"]) {
          const rel = sRels.get(blip["r:embed"]);
          if (rel) {
            const mPath = resolveZipPath(slidePath, rel.target);
            const mBytes = entries.get(mPath);
            if (mBytes) src = `data:${guessMimeFromMediaPath(mPath)};base64,${bytesToBase64(mBytes)}`;
          }
        } else if (blip["r:link"]) {
          const rel = sRels.get(blip["r:link"]);
          if (rel) src = rel.target;
        }
        const srMatch = block.match(/<a:srcRect\b([^>]*)\/?>/);
        const crop = srMatch
          ? (() => {
              const cr = parseXmlAttributes(srMatch[1]);
              return {
                left: Math.max(0, Math.min(1, (Number(cr.l) || 0) / 100000)),
                top: Math.max(0, Math.min(1, (Number(cr.t) || 0) / 100000)),
                right: Math.max(0, Math.min(1, (Number(cr.r) || 0) / 100000)),
                bottom: Math.max(0, Math.min(1, (Number(cr.b) || 0) / 100000)),
              };
            })()
          : undefined;
        const spPr = (block.match(/<p:spPr\b[\s\S]*?<\/p:spPr>/) || [])[0] || "";
        const border = parseDrawingBorderFromXml(spPr);
        elements.push({
          id: elId,
          kind: "image",
          x,
          y,
          width,
          height,
          src,
          alt: cNv.descr || "",
          ...(crop ? { crop } : {}),
          ...(border ? { border } : {}),
        });
        continue;
      }

      if (tag === "p:graphicFrame") {
        const cMatch = block.match(/<c:chart\b[^>]*r:id="([^"]+)"/);
        if (cMatch) {
          const rel = sRels.get(cMatch[1]);
          if (rel) {
            const cPath = resolveZipPath(slidePath, rel.target);
            const cBytes = entries.get(cPath);
            if (cBytes) {
              const parsed = parseBrowserChartXml(decoder.decode(cBytes), elId);
              elements.push({
                id: elId,
                kind: "chart",
                chartType: parsed.type,
                title: parsed.title || cNv.name || "",
                series: parsed.series,
                x,
                y,
                width,
                height,
              });
            }
          }
        }
        continue;
      }

      const spPr = (block.match(/<p:spPr\b[\s\S]*?<\/p:spPr>/) || [])[0] || "";
      const isTxBox = /<p:cNvSpPr\b[^>]*txBox="(?:1|true)"/i.test(block);
      const geom = (spPr.match(/<a:prstGeom\b[^>]*prst="([^"]+)"/) || [])[1] || "rect";
      const spPrNoLn = spPr.replace(/<a:ln\b[\s\S]*?<\/a:ln>/g, "");
      const fillMatch = spPrNoLn.match(/<a:solidFill>[\s\S]*?<a:srgbClr\b[^>]*val="([0-9A-Fa-f]{6})"/);
      const fill = fillMatch ? `#${fillMatch[1].toLowerCase()}` : undefined;
      const border = parseDrawingBorderFromXml(spPr);
      const txBody = (block.match(/<p:txBody\b[\s\S]*?<\/p:txBody>/) || [])[0] || "";
      const paragraphs: string[] = [];
      let fontSize: number | undefined;
      let color: string | undefined;
      const pRe = /<a:p(?:\s[^>]*)?\/>|<a:p(?:\s[^>]*)?(?<!\/)>[\s\S]*?<\/a:p>/g;
      let pm: RegExpExecArray | null;
      while ((pm = pRe.exec(txBody)) !== null) {
        const rPr = pm[0].match(/<a:rPr\b([^>]*)(?:\/>|>([\s\S]*?)<\/a:rPr>)/);
        if (rPr) {
          const ra = parseXmlAttributes(rPr[1]);
          if (fontSize === undefined && ra.sz) fontSize = Number(ra.sz) / 100;
          if (!color) {
            const cm = (rPr[2] || "").match(/<a:srgbClr\b[^>]*val="([0-9A-Fa-f]{6})"/);
            if (cm) color = `#${cm[1].toLowerCase()}`;
          }
        }
        const runs: string[] = [];
        const tRe = /<a:t(?:\s[^>]*)?(?<!\/)>([\s\S]*?)<\/a:t>/g;
        let tm: RegExpExecArray | null;
        while ((tm = tRe.exec(pm[0])) !== null) runs.push(decodeXmlText(tm[1]));
        paragraphs.push(runs.join(""));
      }
      const text = paragraphs.join("\n");
      const kind: SlideElementRecord["kind"] = isTxBox || (!fill && !border && geom === "rect" && text.length > 0) ? "text" : "shape";
      elements.push({
        id: elId,
        kind,
        x,
        y,
        width,
        height,
        ...(kind === "shape" ? { shape: mapOoxmlGeomToShape(geom) } : {}),
        ...(fill ? { fill } : {}),
        ...(border ? { border } : {}),
        ...(text || kind === "text" ? { text } : {}),
        ...(fontSize ? { fontSize } : {}),
        ...(color ? { color } : {}),
      });
    }

    slides.push({ id: `slide-${idx + 1}`, background, elements, speakerNotes });
  });

  if (slides.length === 0) throw new Error("Invalid PPTX file: presentation contains no slides.");
  return { aspectRatio, activeSlideId: slides[0].id, slides };
}

export function buildXlsxBytesFromState(wb: SpreadsheetArtifactState): Uint8Array {
  evaluateWorkbookFormulas(wb);
  const encoder = new TextEncoder();
  const sheetsXml: string[] = [];
  const relsXml: string[] = [];
  const overridesXml: string[] = [];
  const extra: Array<{ name: string; data: Uint8Array }> = [];

  wb.sheets.forEach((sheet, idx) => {
    const n = idx + 1;
    sheetsXml.push(`<sheet name="${escapeXmlText(sheet.name)}" sheetId="${n}" r:id="rId${n}"/>`);
    relsXml.push(`<Relationship Id="rId${n}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${n}.xml"/>`);
    overridesXml.push(`<Override PartName="/xl/worksheets/sheet${n}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`);

    const byRow = new Map<number, Array<{ col: number; ref: string; cell: SpreadsheetCellRecord }>>();
    for (const [ref, cell] of Object.entries(sheet.cells || {})) {
      const p = parseCellRef(ref);
      if (!p) continue;
      const list = byRow.get(p.row + 1) ?? [];
      list.push({ col: p.col, ref: p.canonical, cell });
      byRow.set(p.row + 1, list);
    }
    const rowXml = [...byRow.keys()].sort((a, b) => a - b).map((rowNum) => {
      const rowCells = byRow.get(rowNum)!.sort((a, b) => a.col - b.col).map(({ ref, cell }) => {
        const val = cell.computed !== undefined && cell.computed !== null ? cell.computed : cell.value;
        const trimmedFormula = typeof cell.formula === "string" ? cell.formula.trim() : "";
        const fTag = trimmedFormula.startsWith("=") ? `<f>${escapeXmlText(trimmedFormula.slice(1))}</f>` : "";
        if (typeof val === "number" && Number.isFinite(val)) {
          const exactNumeric = cell.formula
            ? getExactNumericSourceText(cell.computedNumericText, val)
            : getExactNumericSourceText(cell.numericSourceText, val);
          return `<c r="${ref}">${fTag}<v>${escapeXmlText(exactNumeric ?? String(val))}</v></c>`;
        }
        if (typeof val === "boolean") return `<c r="${ref}" t="b">${fTag}<v>${val ? 1 : 0}</v></c>`;
        if (val === null || val === undefined) return fTag ? `<c r="${ref}">${fTag}</c>` : "";
        if (fTag) {
          const strVal = String(val);
          const cellType = OOXML_ERROR_VALUES.has(strVal) ? "e" : "str";
          return `<c r="${ref}" t="${cellType}">${fTag}<v>${escapeXmlText(strVal)}</v></c>`;
        }
        const strVal = String(val);
        if (cell.isError === true && OOXML_ERROR_VALUES.has(strVal)) {
          return `<c r="${ref}" t="e"><v>${escapeXmlText(strVal)}</v></c>`;
        }
        return `<c r="${ref}" t="inlineStr"><is>${openTTag(strVal)}${escapeXmlText(strVal)}</t></is></c>`;
      }).join("");
      return `<row r="${rowNum}">${rowCells}</row>`;
    }).join("");
    extra.push({
      name: `xl/worksheets/sheet${n}.xml`,
      data: encoder.encode(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${rowXml}</sheetData></worksheet>`),
    });
  });

  return buildStoredZipBytes([
    {
      name: "[Content_Types].xml",
      data: encoder.encode(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>${overridesXml.join("")}</Types>`),
    },
    {
      name: "_rels/.rels",
      data: encoder.encode(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>`),
    },
    {
      name: "xl/workbook.xml",
      data: encoder.encode(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets>${sheetsXml.join("")}</sheets></workbook>`),
    },
    {
      name: "xl/_rels/workbook.xml.rels",
      data: encoder.encode(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${relsXml.join("")}</Relationships>`),
    },
    ...extra,
  ]);
}

export function buildPptxBytesFromState(deck: PresentationArtifactState): Uint8Array {
  const encoder = new TextEncoder();
  const EMU = 9525;
  const aspectRatio = String(deck.aspectRatio || "16:9");
  const slideSize = aspectRatio === "4:3"
    ? { cx: 9144000, cy: 6858000, type: "screen4x3" }
    : (aspectRatio === "16:10"
      ? { cx: 9144000, cy: 5715000, type: "screen16x10" }
      : { cx: 9144000, cy: 5143500, type: "screen16x9" });
  const sldIds: string[] = [];
  const presRels: string[] = [];
  const overrides: string[] = [];
  const extra: Array<{ name: string; data: Uint8Array }> = [];

  deck.slides.forEach((slide, idx) => {
    const n = idx + 1;
    sldIds.push(`<p:sldId id="${255 + n}" r:id="rId${n}"/>`);
    presRels.push(`<Relationship Id="rId${n}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide${n}.xml"/>`);
    overrides.push(`<Override PartName="/ppt/slides/slide${n}.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/>`);
    const slideRels: string[] = [];
    const bgHex = normalizeHexRgb(slide.background);
    const bgXml = bgHex ? `<p:bg><p:bgPr><a:solidFill><a:srgbClr val="${bgHex}"/></a:solidFill><a:effectLst/></p:bgPr></p:bg>` : "";

    const elsXml = (slide.elements || []).map((el, ei) => {
      const idNum = ei + 2;
      const xfrm = `<a:xfrm><a:off x="${Math.max(0, Math.round((el.x || 0) * EMU))}" y="${Math.max(0, Math.round((el.y || 0) * EMU))}"/><a:ext cx="${Math.max(EMU, Math.round((el.width || 280) * EMU))}" cy="${Math.max(EMU, Math.round((el.height || 100) * EMU))}"/></a:xfrm>`;
      if (el.kind === "shape") {
        const prst = mapPresentationPresetGeom(el.shape);
        const fillHex = normalizeHexRgb(el.fill);
        const fillXml = fillHex ? `<a:solidFill><a:srgbClr val="${fillHex}"/></a:solidFill>` : `<a:noFill/>`;
        const tx = typeof el.text === "string" && el.text.length > 0
          ? buildPptxTextBodyXml(el, el.text, { defaultColor: "1F2328", defaultFontSizePt: 16 })
          : "";
        return `<p:sp><p:nvSpPr><p:cNvPr id="${idNum}" name="${escapeXmlText(el.id)}"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr>${xfrm}<a:prstGeom prst="${prst}"><a:avLst/></a:prstGeom>${fillXml}</p:spPr>${tx}</p:sp>`;
      }
      const fillHex = normalizeHexRgb(el.fill);
      const fillXml = fillHex ? `<a:solidFill><a:srgbClr val="${fillHex}"/></a:solidFill>` : `<a:noFill/>`;
      const txBodyXml = buildPptxTextBodyXml(el, String(el.text || el.title || el.alt || ""), { defaultColor: "1F2328", defaultFontSizePt: 18 });
      return `<p:sp><p:nvSpPr><p:cNvPr id="${idNum}" name="${escapeXmlText(el.id)}"/><p:cNvSpPr txBox="1"/><p:nvPr/></p:nvSpPr><p:spPr>${xfrm}<a:prstGeom prst="rect"><a:avLst/></a:prstGeom>${fillXml}</p:spPr>${txBodyXml}</p:sp>`;
    }).join("");

    extra.push({
      name: `ppt/slides/slide${n}.xml`,
      data: encoder.encode(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?><p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"><p:cSld>${bgXml}<p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/>${elsXml}</p:spTree></p:cSld></p:sld>`),
    });

    if (slide.speakerNotes) {
      overrides.push(`<Override PartName="/ppt/notesSlides/notesSlide${n}.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.notesSlide+xml"/>`);
      slideRels.push(`<Relationship Id="rIdNotes" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/notesSlide" Target="../notesSlides/notesSlide${n}.xml"/>`);
      const notesParagraphs = String(slide.speakerNotes)
        .split(/\r?\n/)
        .map((line) => `<a:p><a:r>${openATag(line)}${escapeXmlText(line)}</a:t></a:r></a:p>`)
        .join("");
      extra.push({
        name: `ppt/notesSlides/notesSlide${n}.xml`,
        data: encoder.encode(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?><p:notes xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"><p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/><p:sp><p:nvSpPr><p:cNvPr id="2" name="Notes"/><p:cNvSpPr/><p:nvPr><p:ph type="body" idx="1"/></p:nvPr></p:nvSpPr><p:spPr/><p:txBody><a:bodyPr/><a:lstStyle/>${notesParagraphs}</p:txBody></p:sp></p:spTree></p:cSld></p:notes>`),
      });
    }
    extra.push({
      name: `ppt/slides/_rels/slide${n}.xml.rels`,
      data: encoder.encode(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${slideRels.join("")}</Relationships>`),
    });
  });

  return buildStoredZipBytes([
    {
      name: "[Content_Types].xml",
      data: encoder.encode(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/>${overrides.join("")}</Types>`),
    },
    {
      name: "_rels/.rels",
      data: encoder.encode(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="ppt/presentation.xml"/></Relationships>`),
    },
    {
      name: "ppt/presentation.xml",
      data: encoder.encode(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?><p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><p:sldIdLst>${sldIds.join("")}</p:sldIdLst><p:sldSz cx="${slideSize.cx}" cy="${slideSize.cy}" type="${slideSize.type}"/></p:presentation>`),
    },
    {
      name: "ppt/_rels/presentation.xml.rels",
      data: encoder.encode(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${presRels.join("")}</Relationships>`),
    },
    ...extra,
  ]);
}

const DEFAULT_CHART_PALETTE = ["4472C4", "ED7D31", "A5A5A5", "FFC000", "5B9BD5", "70AD47", "264478", "9E480E"];

/** Mirrors `desktop/artifact-session-host.js:buildPresentationHtmlExport`. */
export function buildPresentationHtmlFromState(
  deck: PresentationArtifactState,
  title = "Untitled Presentation",
): string {
  const aspectRatio = String(deck.aspectRatio || "16:9");
  const slideHeightPx = aspectRatio === "4:3" ? 720 : (aspectRatio === "16:10" ? 600 : 540);
  const sections = deck.slides.map((slide, idx) => {
    const items = (slide.elements || []).map((el) => {
      const left = Number.isFinite(Number(el.x)) ? Number(el.x) : 0;
      const top = Number.isFinite(Number(el.y)) ? Number(el.y) : 0;
      const width = Number.isFinite(Number(el.width)) ? Number(el.width) : 320;
      const height = Number.isFinite(Number(el.height)) ? Number(el.height) : 180;
      const borderCss = el.border && el.border.style !== "none"
        ? `border:${Number(el.border.width) || 1}px ${escapeHtmlText(el.border.style || "solid")} ${escapeHtmlText(sanitizeCssBackground(el.border.color || "#000000"))};`
        : "";
      const baseStyle = `position:absolute;left:${left}px;top:${top}px;width:${width}px;height:${height}px;box-sizing:border-box;${borderCss}`;
      if (el.kind === "image") {
        const safeSrc = (isSafeImageDataUrl(el.src) || isSafeHttpImageUrl(el.src)) ? String(el.src).trim() : "";
        const crop = el.crop && typeof el.crop === "object"
          ? `clip-path:inset(${Math.round((Number(el.crop.top) || 0) * 100)}% ${Math.round((Number(el.crop.right) || 0) * 100)}% ${Math.round((Number(el.crop.bottom) || 0) * 100)}% ${Math.round((Number(el.crop.left) || 0) * 100)}%);`
          : "";
        return safeSrc
          ? `<img class="el el-image" src="${escapeHtmlText(safeSrc)}" alt="${escapeHtmlText(el.alt || "")}" style="${baseStyle}object-fit:cover;${crop}"/>`
          : `<div class="el el-image" style="${baseStyle}">${escapeHtmlText(el.alt || "")}</div>`;
      }
      if (el.kind === "shape") {
        const fill = el.fill ? `background:${escapeHtmlText(sanitizeCssBackground(el.fill))};` : "";
        const radius = el.shape === "ellipse" ? "border-radius:50%;" : (el.shape === "rounded" ? "border-radius:12px;" : "");
        const color = el.color ? `color:${escapeHtmlText(sanitizeCssBackground(el.color))};` : "";
        return `<div class="el el-shape" data-shape="${escapeHtmlText(el.shape || "rect")}" style="${baseStyle}${fill}${radius}${color}display:flex;align-items:center;justify-content:center;">${escapeHtmlText(el.text || "")}</div>`;
      }
      if (el.kind === "chart") {
        const rawSeries = Array.isArray(el.series) ? el.series as Array<Record<string, unknown>> : [];
        let vals: number[] = [0];
        let categories: string[] = ["Item 1"];
        let baseColor = DEFAULT_CHART_PALETTE[0];
        if (rawSeries.some((s) => Array.isArray(s?.values))) {
          const first = rawSeries[0];
          const firstVals = Array.isArray(first?.values) ? first.values : [];
          vals = firstVals.length > 0 ? firstVals.map((v) => (Number.isFinite(Number(v)) ? Number(v) : 0)) : [0];
          const firstWithCats = rawSeries.find((s) => Array.isArray(s?.categories) && s.categories.length > 0);
          categories = firstWithCats && Array.isArray(firstWithCats.categories)
            ? vals.map((_, bi) => String(firstWithCats.categories && Array.isArray(firstWithCats.categories) ? (firstWithCats.categories[bi] ?? `Item ${bi + 1}`) : `Item ${bi + 1}`))
            : vals.map((_, bi) => `Item ${bi + 1}`);
          const hex = typeof first?.color === "string" ? /^#?([0-9a-f]{6})$/i.exec(first.color.trim())?.[1]?.toUpperCase() : undefined;
          if (hex) baseColor = hex;
        } else if (rawSeries.length > 0) {
          categories = rawSeries.map((pt, bi) => String(pt?.label || pt?.name || `Item ${bi + 1}`));
          vals = rawSeries.map((pt) => {
            const n = Number(pt?.value ?? pt?.y ?? 0);
            return Number.isFinite(n) ? n : 0;
          });
        }
        const maxVal = Math.max(1, ...vals.map((v) => Math.abs(v)));
        const bars = vals.map((v, bi) => {
          const bh = Math.max(2, Math.round((Math.abs(v) / maxVal) * 70));
          const bw = Math.max(8, Math.floor(180 / Math.max(1, vals.length)) - 4);
          const bx = 10 + bi * (bw + 4);
          const ptColor = typeof rawSeries[bi]?.color === "string"
            ? /^#?([0-9a-f]{6})$/i.exec((rawSeries[bi].color as string).trim())?.[1]?.toUpperCase()
            : undefined;
          const fill = (!rawSeries.some((s) => Array.isArray(s?.values)) && ptColor)
            ? ptColor
            : (rawSeries.some((s) => Array.isArray(s?.values)) ? baseColor : DEFAULT_CHART_PALETTE[bi % DEFAULT_CHART_PALETTE.length]);
          return `<rect x="${bx}" y="${85 - bh}" width="${bw}" height="${bh}" fill="#${fill}"><title>${escapeHtmlText(`${categories[bi] || ""}: ${v}`)}</title></rect>`;
        }).join("");
        return `<figure class="el el-chart" data-chart-type="${escapeHtmlText(el.chartType || "bar")}" style="${baseStyle}margin:0;padding:8px;"><figcaption>${escapeHtmlText(el.title || "")}</figcaption><svg viewBox="0 0 200 100" width="100%" height="85%">${bars}</svg></figure>`;
      }
      const color = el.color ? `color:${escapeHtmlText(sanitizeCssBackground(el.color))};` : "";
      const fill = el.fill ? `background:${escapeHtmlText(sanitizeCssBackground(el.fill))};` : "";
      const fontSize = Number.isFinite(Number(el.fontSize)) ? `font-size:${Number(el.fontSize)}px;` : "";
      const weight = (el as SlideElementRecord & { bold?: boolean }).bold ? "font-weight:700;" : "";
      return `<div class="el el-text" style="${baseStyle}${fill}${color}${fontSize}${weight}white-space:pre-wrap;">${escapeHtmlText(el.text || "")}</div>`;
    }).join("\n");
    const notes = slide.speakerNotes
      ? `<aside class="notes">${escapeHtmlText(slide.speakerNotes)}</aside>`
      : "";
    return `<section class="slide" data-index="${idx}" style="position:relative;width:960px;height:${slideHeightPx}px;overflow:hidden;background:${escapeHtmlText(sanitizeCssBackground(slide.background))}">${items}${notes}</section>`;
  }).join("\n");
  return `<!doctype html><html><head><meta charset="utf-8"><title>${escapeHtmlText(title)}</title></head><body>${sections}</body></html>\n`;
}

// ---------------------------------------------------------------------------
// Local Fallback Engine (used strictly when Electron artifactSession IPC is absent)
// ---------------------------------------------------------------------------

// Keep source layout out of serialized snapshots and release it with the sheet.
const delimitedLayouts = new WeakMap<SpreadsheetSheetRecord, DelimitedLayout>();
type WorkbookWorkspace = { root: string; owner?: WorkspaceRequestOwner | null };
type LocalWriter = (payload: { filePath: string; format: ArtifactSourceFormat; bytes: Uint8Array; bytesBase64: string }) => Promise<void>;
const workspaceWriters = new WeakMap<ArtifactSessionSnapshot, LocalWriter>();

function delimitedVersion(bytes: Uint8Array) {
  // Match workspace/text_codec.py. The text hash excludes one UTF-8 BOM.
  const bom = bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf;
  const byteHash = bytesToHex(sha256(bytes));
  return { byteHash, contentHash: bom ? bytesToHex(sha256(bytes.subarray(3))) : byteHash,
    encoding: bom ? "utf8bom" : "utf8" };
}

function workspaceWriter({ root, owner }: WorkbookWorkspace, path: string, original: Uint8Array): LocalWriter {
  let version = delimitedVersion(original);
  return async ({ bytes }) => {
    const next = delimitedVersion(bytes);
    const content = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    const result = await compareWriteWorkspaceFile(path, version.contentHash, content, root, owner, {
      encoding: next.encoding, sourceEncoding: version.encoding, expectedByteHash: version.byteHash,
    });
    if (!result.ok) throw new Error(result.message);
    const file = result.file;
    // Two conversations can write identical bytes. Only advance this import's version
    // when the workspace and any executor identity in the receipt also match it.
    if (file.byte_hash !== next.byteHash || file.content_hash !== next.contentHash
      || !workspaceFilePathsEqual(file.path, path, root)
      || (file.workspace_root != null && !workspaceRootsEqual(file.workspace_root, root))
      || (file.conversation_id != null && file.conversation_id !== owner?.conversation_id)
      || (file.environment_id != null && file.environment_id !== (owner?.environment_id || "local"))) {
      throw new Error("Saved file does not match the submitted workbook.");
    }
    // The disk advanced even if markSaved will reject a newer in-memory edit.
    version = next;
  };
}

let localSessionSequence = 0;
const localSessions = new Map<string, ArtifactSessionSnapshot>();
const localEventListeners = new Set<(event: ArtifactSessionEvent) => void>();
const localPersistedFiles = new Map<string, { format: ArtifactSourceFormat; bytesBase64: string; updatedAt: number; memoryOnly: boolean }>();

export function getPersistedArtifactFile(filePath: string): { format: ArtifactSourceFormat; bytesBase64: string; updatedAt: number } | null {
  const key = filePath.trim();
  if (!key) return null;
  return localPersistedFiles.get(key) ?? null;
}

export function clearPersistedArtifactFilesForTests(): void {
  localPersistedFiles.clear();
}

export function getDelimitedLayoutRowsForTests(
  sessionId: string,
  sheetId?: string,
): DelimitedLayout["rows"] | undefined {
  const session = localSessions.get(sessionId);
  if (!session || session.artifactType !== "spreadsheet") return undefined;
  const wb = session.state as SpreadsheetArtifactState;
  const sheet = sheetId ? wb.sheets.find((s) => s.id === sheetId) : wb.sheets[0];
  if (!sheet) return undefined;
  return delimitedLayouts.get(sheet)?.rows;
}

const DEFAULT_MAX_OPS = 50_000;
const DEFAULT_MAX_BYTES = 16 * 1024 * 1024;

function utf8ByteLength(value: string): number {
  return new TextEncoder().encode(value).byteLength;
}

function randomHex8(): string {
  const bytes = new Uint8Array(4);
  if (typeof globalThis.crypto?.getRandomValues === "function") {
    globalThis.crypto.getRandomValues(bytes);
    return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  }
  return Math.floor(Math.random() * 0xffffffff).toString(16).padStart(8, "0");
}

export type ArtifactSessionCreateOptions = ArtifactSessionCreatePayload & {
  sourceBytesBase64?: string;
  sourceFormat?: ArtifactSourceFormat;
  delimiter?: "," | "\t";
  maxOps?: number;
  maxBytes?: number;
};

function inferClientSourceFormat(
  artifactType: ArtifactSessionType,
  sourceFormat?: ArtifactSourceFormat,
  filePath?: string | null,
  delimiter?: "," | "\t",
): ArtifactSourceFormat {
  if (sourceFormat) return sourceFormat;
  if (delimiter === "\t") return "tsv";
  const lower = (filePath ?? "").trim().toLowerCase();
  if (lower.endsWith(".tsv")) return "tsv";
  if (lower.endsWith(".csv")) return "csv";
  if (lower.endsWith(".pptx")) return "pptx";
  if (lower.endsWith(".xlsx") || lower.endsWith(".xlsm")) return "xlsx";
  return artifactType === "presentation" ? "pptx" : "xlsx";
}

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
      aspectRatio: "16:9",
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

const SUPPORTED_BORDER_STYLES = new Set<SlideElementBorder["style"]>(["none", "solid", "dashed", "dotted", "double"]);
const SUPPORTED_SLIDE_ELEMENT_KINDS = new Set<SlideElementRecord["kind"]>(["text", "shape", "image", "chart"]);
const CROP_KEYS: ReadonlyArray<keyof SlideElementCrop> = [
  "top",
  "right",
  "bottom",
  "left",
  "topLeft",
  "topRight",
  "bottomLeft",
  "bottomRight",
];

function validateStrictHostCrop(crop: unknown): Partial<SlideElementCrop> | null {
  if (!crop || typeof crop !== "object") return null;
  const src = crop as Record<string, unknown>;
  const out: Partial<SlideElementCrop> = {};
  for (const key of CROP_KEYS) {
    if (src[key] !== undefined) {
      const n = Number(src[key]);
      if (!Number.isFinite(n) || n < 0 || n > 1) {
        throw makeArtifactOpError(`Invalid presentation crop.${key} value (expected 0..1).`, "ERR_INVALID_OP");
      }
      out[key] = n;
    }
  }
  return out;
}

function normalizeHostBorder(border: unknown): SlideElementBorder | null {
  if (!border || typeof border !== "object") return null;
  const src = border as Record<string, unknown>;
  const style = typeof src.style === "string" ? src.style.trim().toLowerCase() : "solid";
  if (!SUPPORTED_BORDER_STYLES.has(style as SlideElementBorder["style"])) {
    throw makeArtifactOpError(`Unsupported border style: ${style}`, "ERR_INVALID_OP");
  }
  const width = src.width !== undefined ? Number(src.width) : 1;
  if (!Number.isFinite(width) || width < 0 || width > 64) {
    throw makeArtifactOpError("Border width must be between 0 and 64.", "ERR_INVALID_OP");
  }
  const color = typeof src.color === "string" && src.color.trim() ? src.color.trim().slice(0, 64) : "#000000";
  return { style: style as SlideElementBorder["style"], color, width };
}

const SUPPORTED_OBJECT_KINDS = new Set<SpreadsheetObjectRecord["kind"]>(["image", "textbox", "checkbox"]);

function createInitialSpreadsheetState(initialState: unknown): SpreadsheetArtifactState {
  const raw = initialState && typeof initialState === "object" ? (initialState as Record<string, unknown>) : null;
  const rawSheets = raw && Array.isArray(raw.sheets) ? raw.sheets : [];
  const sheets: SpreadsheetSheetRecord[] = rawSheets.length > 0
    ? rawSheets.map((item, idx) => {
      const s = item && typeof item === "object" ? (item as Record<string, unknown>) : {};
      return {
        id: typeof s.id === "string" && s.id.trim() ? s.id.trim() : `sheet-${idx + 1}`,
        name: typeof s.name === "string" && s.name.trim() ? s.name.trim() : `Sheet${idx + 1}`,
        cells: s.cells && typeof s.cells === "object" ? { ...(s.cells as Record<string, SpreadsheetCellRecord>) } : {},
        charts: Array.isArray(s.charts) ? [...(s.charts as SpreadsheetChartRecord[])] : [],
        objects: Array.isArray(s.objects) ? [...(s.objects as SpreadsheetObjectRecord[])] : [],
        ...(s.columnWidths && typeof s.columnWidths === "object" ? { columnWidths: { ...(s.columnWidths as Record<string, unknown>) } } : {}),
        ...(s.rowHeights && typeof s.rowHeights === "object" ? { rowHeights: { ...(s.rowHeights as Record<string, unknown>) } } : {}),
        ...(Array.isArray(s.mergedCells) ? { mergedCells: [...s.mergedCells] } : {}),
        ...(s.freeze && typeof s.freeze === "object" ? { freeze: { ...(s.freeze as Record<string, unknown>) } } : {}),
      };
    })
    : [{ id: "sheet-1", name: "Sheet1", cells: {}, charts: [], objects: [] }];
  const state: SpreadsheetArtifactState = { sheets, activeSheetId: sheets[0].id };
  evaluateWorkbookFormulas(state);
  return state;
}

function createInitialPresentationState(initialState: unknown): PresentationArtifactState {
  const raw = initialState && typeof initialState === "object" ? (initialState as Record<string, unknown>) : null;
  const rawSlides = raw && Array.isArray(raw.slides) ? raw.slides : [];
  const slides: PresentationSlideRecord[] = rawSlides.length > 0
    ? rawSlides.map((item, idx) => {
      const s = item && typeof item === "object" ? (item as Record<string, unknown>) : {};
      return {
        id: typeof s.id === "string" && s.id.trim() ? s.id.trim() : `slide-${idx + 1}`,
        background: sanitizeCssBackground(s.background),
        elements: Array.isArray(s.elements) ? [...(s.elements as SlideElementRecord[])] : [],
        speakerNotes: typeof s.speakerNotes === "string" ? s.speakerNotes : "",
      };
    })
    : [{ id: "slide-1", background: "#ffffff", elements: [], speakerNotes: "" }];
  return {
    slides,
    activeSlideId: slides[0].id,
    aspectRatio: typeof raw?.aspectRatio === "string" ? raw.aspectRatio : "16:9",
  };
}

function makeArtifactOpError(
  message: string,
  code:
    | "ERR_INVALID_OP"
    | "ERR_SHEET_NOT_FOUND"
    | "ERR_SLIDE_NOT_FOUND"
    | "ERR_UNSUPPORTED_FORMAT"
    | "ERR_WRITE_LIMIT_EXCEEDED" = "ERR_INVALID_OP",
): Error & { code: string } {
  const err = new Error(message) as Error & { code: string };
  err.code = code;
  return err;
}

function resolveCellSheet(
  wb: SpreadsheetArtifactState,
  { sheetId, sheetName }: Record<string, unknown>,
): SpreadsheetSheetRecord {
  const sheet = sheetId !== undefined
    ? wb.sheets.find((s) => s.id === sheetId)
    : sheetName !== undefined
      ? wb.sheets.find((s) => s.name === sheetName)
      : wb.sheets.find((s) => s.id === wb.activeSheetId) || wb.sheets[0];
  if (!sheet) throw makeArtifactOpError("Target sheet not found.", "ERR_SHEET_NOT_FOUND");
  return sheet;
}

function applySharedAnnotationOp(
  session: ArtifactSessionSnapshot,
  op: Record<string, unknown> & { type: string },
  effectiveClock: number,
  effectiveActor: string,
): Record<string, unknown> | null {
  if (op.type === "annotation.add") {
    const id = typeof op.id === "string" && op.id.trim() ? op.id.trim() : `ann-${randomHex8()}`;
    const annotation = {
      id,
      target: typeof op.target === "string" ? op.target : "",
      comment: typeof op.comment === "string" ? op.comment : "",
      author: typeof op.author === "string" ? op.author : effectiveActor,
      resolved: false,
      createdAt: Date.now(),
      _clock: effectiveClock,
    };
    session.annotations.push(annotation);
    return { applied: true, annotationId: id };
  }
  if (op.type === "annotation.resolve") {
    const found = session.annotations.find((a) => a.id === op.id);
    if (!found) return { applied: false };
    found.resolved = op.resolved !== false;
    return { applied: true, annotationId: found.id };
  }
  return null;
}

function applyLocalOp(
  session: ArtifactSessionSnapshot,
  op: Record<string, unknown> & { type: string },
  effectiveClock = 0,
  effectiveActor = "anonymous",
): Record<string, unknown> {
  const sharedRes = applySharedAnnotationOp(session, op, effectiveClock, effectiveActor);
  if (sharedRes !== null) return sharedRes;
  if (session.artifactType === "spreadsheet") {
    const wb = session.state as SpreadsheetArtifactState;
    const findSheet = (id?: unknown) => wb.sheets.find((s) => s.id === id || s.name === id) || wb.sheets[0];
    switch (op.type) {
      case "sheet.add": {
        const id = typeof op.sheetId === "string" && op.sheetId.trim() ? op.sheetId.trim() : `sheet-${wb.sheets.length + 1}-${Date.now().toString(36)}`;
        if (wb.sheets.some((s) => s.id === id)) return { applied: false, reason: "duplicate_sheet" };
        const name = typeof op.name === "string" && op.name.trim() ? op.name.trim().slice(0, 64) : `Sheet${wb.sheets.length + 1}`;
        wb.sheets.push({ id, name, cells: {}, charts: [], objects: [] });
        evaluateWorkbookFormulas(wb);
        // Align with desktop/artifact-session-host.js: sheet.add keeps wb.activeSheetId unchanged.
        return { applied: true, sheetId: id };
      }
      case "sheet.rename": {
        const s = findSheet(op.sheetId);
        if (!s) throw makeArtifactOpError("Target sheet not found.", "ERR_SHEET_NOT_FOUND");
        const name = typeof op.name === "string" ? op.name.trim().slice(0, 64) : "";
        if (!name) throw makeArtifactOpError("Sheet name is required.", "ERR_INVALID_OP");
        s.name = name;
        evaluateWorkbookFormulas(wb);
        return { applied: true, sheetId: s.id };
      }
      case "sheet.delete": {
        if (wb.sheets.length <= 1) throw makeArtifactOpError("Workbook must retain at least one sheet.", "ERR_INVALID_OP");
        const idx = wb.sheets.findIndex((s) => s.id === op.sheetId);
        if (idx < 0) return { applied: false, reason: "not_found" };
        wb.sheets.splice(idx, 1);
        if (wb.activeSheetId === op.sheetId) wb.activeSheetId = wb.sheets[0].id;
        evaluateWorkbookFormulas(wb);
        return { applied: true, sheetId: op.sheetId };
      }
      case "sheet.reorder": {
        if (!Array.isArray(op.order)) throw makeArtifactOpError("sheet.reorder requires an order array.", "ERR_INVALID_OP");
        const byId = new Map(wb.sheets.map((s) => [s.id, s]));
        const reordered: SpreadsheetArtifactState["sheets"] = [];
        for (const id of op.order) {
          const s = byId.get(id as string);
          if (s) { reordered.push(s); byId.delete(id as string); }
        }
        for (const remaining of byId.values()) reordered.push(remaining);
        wb.sheets = reordered;
        evaluateWorkbookFormulas(wb);
        return { applied: true };
      }
      case "cell.set": {
        const s = resolveCellSheet(wb, op);
        const parsed = parseCellRef(String(op.cell || ""));
        if (!parsed) {
          throw makeArtifactOpError(`Invalid cell reference: ${String(op.cell || "")}`, "ERR_INVALID_OP");
        }
        const existing = s.cells[parsed.canonical];
        if (existing && !compareClock(effectiveClock, effectiveActor, existing._clock || 0, existing._actor || "")) {
          return { applied: false, reason: "lww_stale" };
        }
        const formula = typeof op.formula === "string" && op.formula.trim()
          ? op.formula.trim()
          : (typeof op.value === "string" && op.value.trim().startsWith("=") ? op.value.trim() : null);
        delimitedLayouts.get(s)?.rows[parsed.row]?.formulaSources?.delete(parsed.col);
        const nextValue = formula ? null : ((op.value as string | number | boolean | null) ?? null);
        const exactNumeric = !formula ? getExactNumericSourceText(op.numericSourceText, nextValue) : null;
        s.cells[parsed.canonical] = {
          ...(exactNumeric !== null ? { numericSourceText: exactNumeric } : {}),
          value: nextValue,
          formula,
          computed: null,
          style: op.style && typeof op.style === "object"
            ? { ...(existing?.style || {}), ...(op.style as Record<string, unknown>) }
            : (existing?.style || null),
          _clock: effectiveClock,
          _actor: effectiveActor,
        };
        evaluateWorkbookFormulas(wb);
        return { applied: true, sheetId: s.id, cell: parsed.canonical, computed: s.cells[parsed.canonical].computed };
      }
      case "cell.clear": {
        const s = resolveCellSheet(wb, op);
        const parsed = parseCellRef(String(op.cell || ""));
        if (!parsed) {
          throw makeArtifactOpError(`Invalid cell reference: ${String(op.cell || "")}`, "ERR_INVALID_OP");
        }
        delimitedLayouts.get(s)?.rows[parsed.row]?.formulaSources?.delete(parsed.col);
        delete s.cells[parsed.canonical];
        evaluateWorkbookFormulas(wb);
        return { applied: true, sheetId: s.id, cell: parsed.canonical };
      }
      case "cell.style": {
        const s = resolveCellSheet(wb, op);
        const parsed = parseCellRef(String(op.cell || ""));
        if (!parsed || !op.style || typeof op.style !== "object") {
          throw makeArtifactOpError("cell.style requires valid cell and style object.", "ERR_INVALID_OP");
        }
        const existing = s.cells[parsed.canonical] ?? {
          value: null,
          formula: null,
          computed: null,
          style: null,
          _clock: effectiveClock,
          _actor: effectiveActor,
        };
        existing.style = { ...(existing.style || {}), ...(op.style as Record<string, unknown>) };
        existing._clock = effectiveClock;
        existing._actor = effectiveActor;
        s.cells[parsed.canonical] = existing;
        return { applied: true, sheetId: s.id, cell: parsed.canonical };
      }
      case "chart.upsert": {
        const s = findSheet(op.sheetId);
        if (!s || !op.chart || typeof op.chart !== "object") {
          throw makeArtifactOpError("chart.upsert requires a chart definition.", "ERR_INVALID_OP");
        }
        const chart = op.chart as Record<string, unknown>;
        const chartType = String(chart.type || "").trim().toLowerCase();
        if (!SUPPORTED_ARTIFACT_CHART_TYPES.includes(chartType as ArtifactChartType)) {
          throw makeArtifactOpError(
            `Unsupported chart type '${chartType}'. Supported: ${SUPPORTED_ARTIFACT_CHART_TYPES.join(", ")}`,
            "ERR_INVALID_OP",
          );
        }
        const id = typeof chart.id === "string" && chart.id.trim()
          ? chart.id.trim()
          : `chart-${Date.now().toString(36)}`;
        const record: SpreadsheetChartRecord = {
          id,
          type: chartType as ArtifactChartType,
          title: typeof chart.title === "string" ? chart.title.slice(0, 200) : "",
          dataRange: typeof chart.dataRange === "string" ? chart.dataRange.trim() : "",
          series: Array.isArray(chart.series) ? chart.series : [],
          position: chart.position && typeof chart.position === "object"
            ? { ...(chart.position as { x: number; y: number; width: number; height: number }) }
            : { x: 0, y: 0, width: 480, height: 300 },
          options: chart.options && typeof chart.options === "object"
            ? { ...(chart.options as Record<string, unknown>) }
            : {},
          _clock: effectiveClock,
          _actor: effectiveActor,
        };
        const idx = s.charts.findIndex((c) => c.id === id);
        if (idx >= 0 && s.charts[idx]?.sourceAnchor) record.sourceAnchor = s.charts[idx].sourceAnchor;
        if (idx >= 0) s.charts[idx] = record;
        else s.charts.push(record);
        return { applied: true, sheetId: s.id, chartId: id };
      }
      case "chart.delete": {
        const s = findSheet(op.sheetId);
        if (!s) return { applied: false };
        const before = s.charts.length;
        s.charts = s.charts.filter((c) => c.id !== op.chartId);
        return { applied: s.charts.length !== before };
      }
      case "object.upsert": {
        const s = findSheet(op.sheetId);
        if (!s || !op.object || typeof op.object !== "object") {
          throw makeArtifactOpError("object.upsert requires an object payload.", "ERR_INVALID_OP");
        }
        const obj = op.object as Record<string, unknown>;
        const kind = String(obj.kind || "").trim().toLowerCase() as SpreadsheetObjectRecord["kind"];
        if (!SUPPORTED_OBJECT_KINDS.has(kind)) {
          throw makeArtifactOpError(`Unsupported spreadsheet object kind: ${kind}`, "ERR_INVALID_OP");
        }
        const id = typeof obj.id === "string" && obj.id.trim()
          ? obj.id.trim()
          : `obj-${Date.now().toString(36)}`;
        const record: SpreadsheetObjectRecord = {
          id,
          kind,
          ...(kind === "image"
            ? {
              src: typeof obj.src === "string" ? obj.src : "",
              alt: typeof obj.alt === "string" ? obj.alt : "",
            }
            : {}),
          ...(kind === "textbox" ? { text: typeof obj.text === "string" ? obj.text : "" } : {}),
          ...(kind === "checkbox"
            ? {
              label: typeof obj.label === "string" ? obj.label : "",
              checked: Boolean(obj.checked),
              linkedCell: typeof obj.linkedCell === "string" ? obj.linkedCell : null,
            }
            : {}),
          position: obj.position && typeof obj.position === "object"
            ? { ...(obj.position as { x: number; y: number; width: number; height: number }) }
            : { x: 0, y: 0, width: 160, height: 48 },
          _clock: effectiveClock,
          _actor: effectiveActor,
        };
        const idx = s.objects.findIndex((o) => o.id === id);
        if (idx >= 0 && s.objects[idx]?.sourceAnchor) record.sourceAnchor = s.objects[idx].sourceAnchor;
        if (idx >= 0) s.objects[idx] = record;
        else s.objects.push(record);
        return { applied: true, sheetId: s.id, objectId: id };
      }
      case "object.delete": {
        const s = findSheet(op.sheetId);
        if (!s) return { applied: false };
        const before = s.objects.length;
        s.objects = s.objects.filter((o) => o.id !== op.objectId);
        return { applied: s.objects.length !== before };
      }
      default:
        throw makeArtifactOpError(`Unsupported spreadsheet op: ${String(op.type || "")}`, "ERR_INVALID_OP");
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
        if (deck.slides.some((s) => s.id === id)) return { applied: false, reason: "duplicate_slide" };
        const slide: PresentationSlideRecord = {
          id,
          background: sanitizeCssBackground(op.background),
          elements: [],
          speakerNotes: typeof op.speakerNotes === "string" ? op.speakerNotes : "",
        };
        const idx = Number.isInteger(op.index) && (op.index as number) >= 0 && (op.index as number) <= deck.slides.length
          ? (op.index as number)
          : deck.slides.length;
        deck.slides.splice(idx, 0, slide);
        // Align with desktop/artifact-session-host.js: slide.add keeps deck.activeSlideId unchanged.
        return { applied: true, slideId: id, index: idx };
      }
      case "slide.delete": {
        if (deck.slides.length <= 1) {
          throw makeArtifactOpError("Presentation must retain at least one slide.", "ERR_INVALID_OP");
        }
        const idx = deck.slides.findIndex((s) => s.id === op.slideId);
        if (idx < 0) return { applied: false, reason: "not_found" };
        deck.slides.splice(idx, 1);
        if (deck.activeSlideId === op.slideId) deck.activeSlideId = deck.slides[0].id;
        return { applied: true, slideId: op.slideId };
      }
      case "slide.reorder": {
        if (!Array.isArray(op.order)) {
          throw makeArtifactOpError("slide.reorder requires an order array.", "ERR_INVALID_OP");
        }
        const map = new Map(deck.slides.map((s) => [s.id, s]));
        const next: PresentationSlideRecord[] = [];
        for (const id of op.order) {
          const s = map.get(id as string);
          if (s) {
            next.push(s);
            map.delete(id as string);
          }
        }
        for (const rem of map.values()) next.push(rem);
        deck.slides = next;
        return { applied: true };
      }
      case "slide.setSpeakerNotes": {
        const slide = findSlide(op.slideId);
        if (!slide) throw makeArtifactOpError("Target slide not found.", "ERR_SLIDE_NOT_FOUND");
        if (!compareClock(effectiveClock, effectiveActor, slide._notesClock || 0, slide._notesActor || "")) {
          return { applied: false, reason: "lww_stale" };
        }
        slide.speakerNotes = typeof op.speakerNotes === "string" ? op.speakerNotes : "";
        slide._notesClock = effectiveClock;
        slide._notesActor = effectiveActor;
        return { applied: true, slideId: slide.id };
      }
      case "slide.updateBackground": {
        const slide = findSlide(op.slideId);
        if (!slide) throw makeArtifactOpError("Target slide not found.", "ERR_SLIDE_NOT_FOUND");
        slide.background = sanitizeCssBackground(op.background);
        return { applied: true, slideId: slide.id };
      }
      case "element.upsert": {
        const slide = findSlide(op.slideId);
        if (!slide || !op.element || typeof op.element !== "object") {
          throw makeArtifactOpError("element.upsert requires slideId and element payload.", "ERR_INVALID_OP");
        }
        const el = op.element as Partial<SlideElementRecord>;
        const kind = String(el.kind || "").trim().toLowerCase() as SlideElementRecord["kind"];
        if (!SUPPORTED_SLIDE_ELEMENT_KINDS.has(kind)) {
          throw makeArtifactOpError(`Unsupported slide element kind: ${kind}`, "ERR_INVALID_OP");
        }
        if (
          kind === "chart"
          && el.chartType
          && !SUPPORTED_ARTIFACT_CHART_TYPES.includes(String(el.chartType).toLowerCase() as ArtifactChartType)
        ) {
          throw makeArtifactOpError(`Unsupported chart type: ${String(el.chartType)}`, "ERR_INVALID_OP");
        }
        const id = typeof el.id === "string" && el.id.trim()
          ? el.id.trim()
          : `el-${Date.now().toString(36)}`;
        const idx = slide.elements.findIndex((item) => item.id === id);
        const existing = idx >= 0 ? slide.elements[idx] : undefined;
        if (existing && !compareClock(effectiveClock, effectiveActor, existing._clock || 0, existing._actor || "")) {
          return { applied: false, reason: "lww_stale" };
        }
        const validatedCrop = el.crop !== undefined ? validateStrictHostCrop(el.crop) : (existing?.crop ?? null);
        const validatedBorder = el.border !== undefined ? normalizeHostBorder(el.border) : (existing?.border ?? null);
        const merged: SlideElementRecord = {
          ...(existing || {}),
          ...el,
          id,
          kind,
          x: Number.isFinite(Number(el.x)) ? Number(el.x) : (existing?.x ?? 0),
          y: Number.isFinite(Number(el.y)) ? Number(el.y) : (existing?.y ?? 0),
          width: Number.isFinite(Number(el.width)) ? Number(el.width) : (existing?.width ?? 320),
          height: Number.isFinite(Number(el.height)) ? Number(el.height) : (existing?.height ?? 180),
          ...(validatedCrop ? { crop: validatedCrop } : {}),
          ...(validatedBorder ? { border: validatedBorder } : {}),
          _clock: effectiveClock,
          _actor: effectiveActor,
        };
        if (idx >= 0) slide.elements[idx] = merged;
        else slide.elements.push(merged);
        return { applied: true, slideId: slide.id, elementId: id };
      }
      case "element.delete": {
        const slide = findSlide(op.slideId);
        if (!slide) return { applied: false };
        const before = slide.elements.length;
        slide.elements = slide.elements.filter((e) => e.id !== op.elementId);
        return { applied: slide.elements.length !== before };
      }
      default:
        throw makeArtifactOpError(`Unsupported presentation op: ${String(op.type || "")}`, "ERR_INVALID_OP");
    }
  }
  if (op.type === "block.upsert") {
    const doc = session.state as { blocks: Array<{ id: string; text: string; kind: string; _clock?: number; _actor?: string }> };
    if (!Array.isArray(doc.blocks)) doc.blocks = [];
    const id = typeof op.id === "string" && op.id.trim()
      ? op.id.trim()
      : `blk-${Math.random().toString(16).slice(2, 10)}`;
    const idx = doc.blocks.findIndex((b) => b.id === id);
    const existing = idx >= 0 ? doc.blocks[idx] : null;
    if (existing && !compareClock(effectiveClock, effectiveActor, existing._clock || 0, existing._actor || "")) {
      return { applied: false, reason: "lww_stale" };
    }
    const nextBlock = {
      id,
      text: String(op.text ?? ""),
      kind: String(op.kind || "paragraph"),
      _clock: effectiveClock,
      _actor: effectiveActor,
    };
    if (idx >= 0) doc.blocks[idx] = nextBlock;
    else doc.blocks.push(nextBlock);
    return { applied: true, blockId: id };
  }
  throw makeArtifactOpError(`Unsupported document op: ${op.type}`, "ERR_INVALID_OP");
}

export interface ArtifactSessionHandle<TState> {
  mode: "desktop-host" | "local-browser";
  snapshot: ArtifactSessionSnapshot<TState>;
}

export const artifactSessionClient = {
  hasDesktopHost(): boolean {
    return typeof desktop()?.artifactSession?.create === "function";
  },

  async create<TState>(payload: ArtifactSessionCreateOptions, workspace?: WorkbookWorkspace): Promise<ArtifactSessionHandle<TState>> {
    const api = desktop()?.artifactSession;
    if (api && typeof api.create === "function") {
      if (typeof api.ensureHost === "function") {
        await api.ensureHost();
      }
      const snapshot = await api.create<TState>(payload as ArtifactSessionCreatePayload);
      return { mode: "desktop-host", snapshot };
    }
    const id = payload.sessionId?.trim().slice(0, 128)
      || `local-art-${globalThis.crypto?.randomUUID?.() ?? ++localSessionSequence}`;
    const now = Date.now();
    let layout: DelimitedLayout | undefined;
    let writer: LocalWriter | undefined;
    let resolvedState: unknown = payload.initialState;
    const normalizedPath = payload.filePath?.trim() || null;

    if (!resolvedState) {
      const cached = !workspace && normalizedPath ? localPersistedFiles.get(normalizedPath) : undefined;
      // In-memory saves overlay the original input. After a file write, a fresh
      // read (including an empty file) is authoritative on the next open.
      const persisted = cached?.memoryOnly || payload.sourceBytesBase64 == null ? cached : undefined;
      const effectiveBase64 = persisted?.bytesBase64 ?? payload.sourceBytesBase64;
      const effectiveFormat = persisted?.format ?? inferClientSourceFormat(
        payload.artifactType,
        payload.sourceFormat,
        normalizedPath,
        payload.delimiter,
      );
      if (effectiveBase64 != null) {
        const bytes = base64ToBytes(effectiveBase64);
        if (payload.artifactType === "spreadsheet") {
          if (effectiveFormat === "csv" || effectiveFormat === "tsv") {
            let text: string;
            try {
              text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
            } catch {
              throw new Error("Delimited file is not valid UTF-8.");
            }
            if (workspace && workspace.owner !== undefined && !payload.sessionId
              && normalizedPath && normalizedPath === payload.filePath
              && isAbsoluteWorkspacePath(normalizeWorkspacePath(workspace.root))
              && workspacePathWithin(normalizedPath, workspace.root)
              && normalizedPath.toLowerCase().endsWith("." + effectiveFormat)
              && (!workspace.owner || (workspace.owner.session_id && workspace.owner.conversation_id
                && !workspace.owner.path_uri && (!workspace.owner.environment_id || workspace.owner.environment_id === "local")))) {
              writer = workspaceWriter(workspace, normalizedPath, bytes);
            }
            layout = { bom: text.startsWith("\uFEFF"), rows: [] };
            resolvedState = buildInitialSpreadsheetFromCsv(text, "Sheet1", {
              layout,
              delimiter: effectiveFormat === "tsv" || payload.delimiter === "\t" ? "\t" : ",",
            });
          } else {
            resolvedState = await parseXlsxBytesToState(bytes);
          }
        } else if (payload.artifactType === "presentation") {
          resolvedState = await parsePptxBytesToState(bytes);
        }
      }
    }

    const state = (resolvedState ?? createDefaultState(payload.artifactType)) as TState;
    let clonedState = JSON.parse(JSON.stringify(state)) as TState;
    if (payload.artifactType === "spreadsheet") {
      clonedState = createInitialSpreadsheetState(clonedState) as TState;
    } else if (payload.artifactType === "presentation") {
      clonedState = createInitialPresentationState(clonedState) as TState;
    }
    const snapshot: ArtifactSessionSnapshot<TState> = {
      sessionId: id,
      artifactType: payload.artifactType,
      title: payload.title?.trim() || (payload.artifactType === "spreadsheet" ? "Untitled Workbook" : "Untitled Presentation"),
      filePath: normalizedPath,
      revision: 0,
      lamportClock: 0,
      dirty: false,
      paused: false,
      pauseReason: null,
      syncState: "synced",
      lastSavedRevision: 0,
      limits: {
        maxOps: Math.max(1, Math.floor(Number(payload.maxOps) || DEFAULT_MAX_OPS)),
        maxBytes: Math.max(1024, Math.floor(Number(payload.maxBytes) || DEFAULT_MAX_BYTES)),
        opCount: 0,
        estimatedBytes: utf8ByteLength(JSON.stringify(clonedState)),
      },
      annotations: [],
      createdAt: now,
      updatedAt: now,
      state: clonedState,
    };
    // Office parsing can yield, so check ownership immediately before registration.
    if (localSessions.has(id)) throw new Error(`Artifact session already exists: ${id}`);
    if (layout) delimitedLayouts.set((snapshot.state as SpreadsheetArtifactState).sheets[0], layout);
    if (writer) workspaceWriters.set(snapshot, writer);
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
    if (session.paused) {
      throw makeArtifactOpError(
        session.pauseReason || "Editing is paused because session write limits were exceeded.",
        "ERR_WRITE_LIMIT_EXCEEDED",
      );
    }
    if (!Array.isArray(ops) || ops.length === 0) {
      throw makeArtifactOpError("applyOps requires a non-empty ops array.", "ERR_INVALID_OP");
    }
    if (session.limits.opCount + ops.length > session.limits.maxOps) {
      session.paused = true;
      session.pauseReason = `Session exceeded maximum operation budget (${session.limits.maxOps}).`;
      session.syncState = "paused";
      for (const listener of localEventListeners) {
        listener({ event: "session.paused", sessionId, reason: session.pauseReason, revision: session.revision });
      }
      throw makeArtifactOpError(session.pauseReason, "ERR_WRITE_LIMIT_EXCEEDED");
    }
    // Snapshot all mutable per-session fields and spreadsheet delimited layout metadata
    // so a mid-batch throw leaves zero partial mutation (matching host restoreSnapshot).
    const rollbackSnapshot = {
      state: JSON.parse(JSON.stringify(session.state)),
      annotations: JSON.parse(JSON.stringify(session.annotations)),
      lamportClock: session.lamportClock,
      revision: session.revision,
      dirty: session.dirty,
      paused: session.paused,
      pauseReason: session.pauseReason,
      syncState: session.syncState,
      lastSavedRevision: session.lastSavedRevision,
      updatedAt: session.updatedAt,
      limits: { ...session.limits },
    };
    const prevDelimitedLayouts: Array<{
      sheetId: string;
      layout: DelimitedLayout;
      formulaSourcesByRow: Map<number, Array<[number, string]>>;
    }> = [];
    if (session.artifactType === "spreadsheet") {
      const wb = session.state as SpreadsheetArtifactState;
      for (const sheet of wb.sheets || []) {
        const layout = delimitedLayouts.get(sheet);
        if (!layout) continue;
        const formulaSourcesByRow = new Map<number, Array<[number, string]>>();
        for (let r = 0; r < layout.rows.length; r += 1) {
          const sources = layout.rows[r]?.formulaSources;
          if (sources) {
            formulaSourcesByRow.set(r, Array.from(sources.entries()));
          }
        }
        prevDelimitedLayouts.push({ sheetId: sheet.id, layout, formulaSourcesByRow });
      }
    }
    const restoreSnapshot = () => {
      session.state = rollbackSnapshot.state;
      session.annotations = rollbackSnapshot.annotations;
      session.lamportClock = rollbackSnapshot.lamportClock;
      session.revision = rollbackSnapshot.revision;
      session.dirty = rollbackSnapshot.dirty;
      session.paused = rollbackSnapshot.paused;
      session.pauseReason = rollbackSnapshot.pauseReason;
      session.syncState = rollbackSnapshot.syncState;
      session.lastSavedRevision = rollbackSnapshot.lastSavedRevision;
      session.updatedAt = rollbackSnapshot.updatedAt;
      session.limits = rollbackSnapshot.limits;
      if (prevDelimitedLayouts.length > 0) {
        const restoredWb = session.state as SpreadsheetArtifactState;
        for (const saved of prevDelimitedLayouts) {
          for (let r = 0; r < saved.layout.rows.length; r += 1) {
            const record = saved.layout.rows[r];
            if (!record) continue;
            const entries = saved.formulaSourcesByRow.get(r);
            if (entries) {
              record.formulaSources = new Map(entries);
            } else if ("formulaSources" in record) {
              delete record.formulaSources;
            }
          }
          const restoredSheet = restoredWb.sheets.find((s) => s.id === saved.sheetId);
          if (restoredSheet) delimitedLayouts.set(restoredSheet, saved.layout);
        }
      }
    };
    let results: ArtifactSessionApplyOpsResult<TState>["results"];
    try {
      results = ops.map((op) => {
        if (!op || typeof op !== "object" || typeof op.type !== "string") {
          throw makeArtifactOpError("Each CRDT operation must be an object with a string type.", "ERR_INVALID_OP");
        }
        const incomingClock = Number.isInteger(op.clock) ? (op.clock as number) : session.lamportClock + 1;
        session.lamportClock = Math.max(session.lamportClock, incomingClock) + 1;
        const effectiveClock = Number.isInteger(op.clock) ? (op.clock as number) : session.lamportClock;
        const effectiveActor = typeof op.actorId === "string" && op.actorId.trim()
          ? op.actorId.trim()
          : String(actorId || "anonymous");
        const res = applyLocalOp(session, op, effectiveClock, effectiveActor);
        return { opType: op.type, clock: effectiveClock, actorId: effectiveActor, ...res };
      });
    } catch (err) {
      restoreSnapshot();
      throw err;
    }
    const estimatedBytes = utf8ByteLength(JSON.stringify(session.state));
    if (estimatedBytes > session.limits.maxBytes) {
      restoreSnapshot();
      session.paused = true;
      session.pauseReason = `Session exceeded maximum byte budget (${session.limits.maxBytes} bytes).`;
      session.syncState = "paused";
      for (const listener of localEventListeners) {
        listener({ event: "session.paused", sessionId, reason: session.pauseReason, revision: session.revision });
      }
      throw makeArtifactOpError(session.pauseReason, "ERR_WRITE_LIMIT_EXCEEDED");
    }
    session.limits.opCount += ops.length;
    session.limits.estimatedBytes = estimatedBytes;
    session.revision += 1;
    session.dirty = true;
    session.syncState = "dirty";
    session.updatedAt = Date.now();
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

  async markSaved(
    sessionId: string,
    options?: {
      expectedRevision?: number;
      requireFileWrite?: boolean;
      persistLocalBytes?: LocalWriter;
    },
  ): Promise<ArtifactSessionSnapshot> {
    const api = desktop()?.artifactSession;
    if (api && typeof api.markSaved === "function") {
      return api.markSaved(sessionId, options?.expectedRevision);
    }
    const session = localSessions.get(sessionId);
    if (!session) throw new Error(`Artifact session not found: ${sessionId}`);

    const revision = options?.expectedRevision ?? session.revision;
    const checkRevision = () => {
      if (revision !== session.revision) throw new Error("Document changed during save. Save again to include newer edits.");
    };
    checkRevision();

    // A browser session cache cannot acknowledge a workspace file write.
    const writeWorkspace = workspaceWriters.get(session);
    const persistLocalBytes = writeWorkspace ?? options?.persistLocalBytes;
    if (options?.requireFileWrite && (!session.filePath || !persistLocalBytes)) {
      throw new Error("File writes are unavailable");
    }
    if (session.filePath) {
      const fmt = inferClientSourceFormat(session.artifactType, undefined, session.filePath);
      let bytes: Uint8Array;
      if (session.artifactType === "spreadsheet") {
        const wb = session.state as SpreadsheetArtifactState;
        if (fmt === "csv" || fmt === "tsv") {
          if (wb.sheets.length > 1) {
            throw makeArtifactOpError("CSV and TSV can only store one sheet. Export as XLSX to keep all sheets.", "ERR_UNSUPPORTED_FORMAT");
          }
          const sheet = wb.sheets.find((s) => s.id === wb.activeSheetId) || wb.sheets[0];
          const text = sheet ? exportSheetToCsv(sheet, fmt === "tsv" ? "\t" : ",", true) : "";
          bytes = new TextEncoder().encode(text);
        } else {
          bytes = buildXlsxBytesFromState(wb);
        }
      } else if (session.artifactType === "presentation") {
        bytes = buildPptxBytesFromState(session.state as PresentationArtifactState);
      } else {
        bytes = new TextEncoder().encode(JSON.stringify(session, null, 2));
      }
      const bytesBase64 = bytesToBase64(bytes);
      if (persistLocalBytes) {
        await persistLocalBytes({ filePath: session.filePath, format: fmt, bytes, bytesBase64 });
        checkRevision();
      }
      if (!writeWorkspace) localPersistedFiles.set(session.filePath, {
        format: fmt, bytesBase64, updatedAt: Date.now(), memoryOnly: !options?.persistLocalBytes,
      });
    }

    session.dirty = false;
    session.lastSavedRevision = session.revision;
    if (!session.paused) session.syncState = "synced";
    session.updatedAt = Date.now();
    const savedSnapshot = JSON.parse(JSON.stringify(session)) as ArtifactSessionSnapshot;
    for (const listener of localEventListeners) {
      listener({ event: "session.saved", sessionId, revision: session.revision, dirty: false, snapshot: savedSnapshot });
    }
    return savedSnapshot;
  },

  async retrySync<TState>(sessionId: string): Promise<ArtifactSessionSnapshot<TState>> {
    const api = desktop()?.artifactSession;
    if (api && typeof api.retrySync === "function") {
      return api.retrySync<TState>(sessionId);
    }
    const session = localSessions.get(sessionId);
    if (!session) throw new Error(`Artifact session not found: ${sessionId}`);
    if (!session.paused) {
      session.syncState = session.dirty ? "dirty" : "synced";
    }
    return JSON.parse(JSON.stringify(session)) as ArtifactSessionSnapshot<TState>;
  },

  async exportSession(
    sessionId: string,
    format: "xlsx" | "pptx" | "html" | "json" | "csv" | "tsv",
    sheetId?: string,
  ): Promise<ArtifactSessionExportResult> {
    const api = desktop()?.artifactSession;
    if (api && typeof api.export === "function") {
      return api.export({ sessionId, format, ...(sheetId !== undefined ? { sheetId } : {}) });
    }
    const session = localSessions.get(sessionId);
    if (!session) throw new Error(`Artifact session not found: ${sessionId}`);
    if (format === "csv" || format === "tsv") {
      if (session.artifactType !== "spreadsheet") throw new Error("Expected a spreadsheet session.");
      const wb = session.state as SpreadsheetArtifactState;
      const sheet = sheetId == null
        ? wb.sheets.find((s) => s.id === wb.activeSheetId) || wb.sheets[0]
        : wb.sheets.find((s) => s.id === sheetId);
      if (!sheet) throw new Error("Target sheet not found.");
      const tsv = format === "tsv";
      const bytes = new TextEncoder().encode(exportSheetToCsv(sheet, tsv ? "\t" : ","));
      return {
        sessionId,
        artifactType: session.artifactType,
        format,
        mimeType: tsv ? "text/tab-separated-values;charset=utf-8" : "text/csv;charset=utf-8",
        revision: session.revision,
        sizeBytes: bytes.byteLength,
        dataBase64: bytesToBase64(bytes),
      };
    }
    if (format === "xlsx" && session.artifactType === "spreadsheet") {
      const bytes = buildXlsxBytesFromState(session.state as SpreadsheetArtifactState);
      return {
        sessionId,
        artifactType: session.artifactType,
        format: "xlsx",
        mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        revision: session.revision,
        sizeBytes: bytes.byteLength,
        dataBase64: bytesToBase64(bytes),
      };
    }
    if (format === "pptx" && session.artifactType === "presentation") {
      const bytes = buildPptxBytesFromState(session.state as PresentationArtifactState);
      return {
        sessionId,
        artifactType: session.artifactType,
        format: "pptx",
        mimeType: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
        revision: session.revision,
        sizeBytes: bytes.byteLength,
        dataBase64: bytesToBase64(bytes),
      };
    }
    if (format === "html" && session.artifactType === "presentation") {
      const html = buildPresentationHtmlFromState(session.state as PresentationArtifactState, session.title);
      const bytes = new TextEncoder().encode(html);
      return {
        sessionId,
        artifactType: session.artifactType,
        format: "html",
        mimeType: "text/html",
        revision: session.revision,
        sizeBytes: bytes.byteLength,
        dataBase64: bytesToBase64(bytes),
      };
    }
    const content = JSON.stringify(session, null, 2);
    const bytes = new TextEncoder().encode(content);
    return {
      sessionId,
      artifactType: session.artifactType,
      format: "json",
      mimeType: "application/json",
      revision: session.revision,
      sizeBytes: bytes.byteLength,
      dataBase64: bytesToBase64(bytes),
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
    aspectRatio?: string;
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
    aspectRatio?: string;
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
