"use strict";

const crypto = require("node:crypto");
const { EventEmitter } = require("node:events");
const fs = require("node:fs");
const net = require("node:net");
const { createLocalIpcServer } = require("./local-ipc-server");
const path = require("node:path");
const zlib = require("node:zlib");
const { buildBoundedZipBuffer } = require("./crash-reporter");

// ---------------------------------------------------------------------------
// Constants & Schemas (Codex ArtifactSessionHostLifecycle parity)
// ---------------------------------------------------------------------------

const MAX_FRAME_BYTES = 8 * 1024 * 1024;
const DEFAULT_MAX_OPS = 50_000;
const DEFAULT_MAX_BYTES = 16 * 1024 * 1024;
const DEFAULT_HISTORY_LIMIT = 2_000;
const MAX_FORMULA_DEPTH = 64;
const MAX_FORMULA_LENGTH = 8_192;
const MAX_XLSX_COL = 16_383; // 0-based: A (0) .. XFD (16383), i.e. 16,384 Excel columns
const MAX_XLSX_ROW = 1_048_576;
// ECMA-376 ST_Error values valid for OOXML t="e" formula error cells.
// Non-standard internal errors (#CYCLE!, #LIMIT!, #ERROR!) must remain t="str".
const OOXML_ERROR_VALUES = new Set(["#DIV/0!", "#VALUE!", "#REF!", "#NAME?", "#N/A", "#NUM!", "#NULL!"]);

const SAFE_CSS_HEX_RE = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/;
const SAFE_CSS_NAMED_RE = /^[a-zA-Z]{3,24}$/;
const SAFE_CSS_COLOR_FN_RE = /^(?:rgb|rgba|hsl|hsla)\(\s*[0-9.%\s,/+-]+(?:deg|rad|turn)?[0-9.%\s,/+-]*\)$/i;
const SAFE_CSS_GRADIENT_RE = /^(?:linear|radial)-gradient\(\s*[a-zA-Z0-9#%,.\s/+-]+\)$/i;
const UNSAFE_CSS_TOKEN_RE = /[;{}<>'"\\]|url\s*\(|expression\s*\(|javascript:|data:|@import/i;

function sanitizeCssBackground(raw) {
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

const SUPPORTED_ARTIFACT_TYPES = Object.freeze(["spreadsheet", "presentation", "document"]);
const SUPPORTED_CHART_TYPES = Object.freeze([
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
]);
const SUPPORTED_CHART_TYPE_SET = new Set(SUPPORTED_CHART_TYPES);
const SUPPORTED_BORDER_STYLES = new Set(["none", "solid", "dashed", "dotted", "double"]);
const SUPPORTED_OBJECT_KINDS = new Set(["image", "textbox", "checkbox"]);
const SUPPORTED_SLIDE_ELEMENT_KINDS = new Set(["text", "shape", "image", "chart"]);
const CROP_KEYS = ["top", "right", "bottom", "left", "topLeft", "topRight", "bottomLeft", "bottomRight"];

const ADMIN_ONLY_METHODS = new Set([
  "session.create",
  "session.destroy",
  "host.rotateGeneration",
  "host.shutdown",
  "host.stats",
]);

const SHARED_READ_WRITE_METHODS = new Set([
  "session.get",
  "session.list",
  "session.applyOps",
  "session.export",
  "session.markSaved",
  "session.retrySync",
  "session.subscribe",
  "session.unsubscribe",
  "host.ping",
]);

function makeHostError(message, code, details = null) {
  const error = new Error(message);
  error.code = code;
  if (details) error.details = details;
  return error;
}

function timingSafeTokenEquals(provided, expected) {
  if (typeof provided !== "string" || typeof expected !== "string" || !provided || !expected) {
    return false;
  }
  const a = Buffer.from(provided, "utf8");
  const b = Buffer.from(expected, "utf8");
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function randomToken() {
  return crypto.randomBytes(32).toString("hex");
}

function escapeXml(text) {
  return String(text ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function needsXmlSpacePreserve(text) {
  return /^\s|\s$|[\r\n\t]| {2}/.test(String(text ?? ""));
}

function openATag(text) {
  return needsXmlSpacePreserve(text) ? `<a:t xml:space="preserve">` : "<a:t>";
}

function openTTag(text) {
  return needsXmlSpacePreserve(text) ? `<t xml:space="preserve">` : "<t>";
}

function escapeHtml(text) {
  return String(text ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function colLettersToIndex(letters) {
  let idx = 0;
  const upper = String(letters || "").toUpperCase();
  for (let i = 0; i < upper.length; i += 1) {
    const code = upper.charCodeAt(i);
    if (code < 65 || code > 90) return -1;
    idx = idx * 26 + (code - 64);
  }
  return idx - 1;
}

function colIndexToLetters(index) {
  let n = index + 1;
  let out = "";
  while (n > 0) {
    const rem = (n - 1) % 26;
    out = String.fromCharCode(65 + rem) + out;
    n = Math.floor((n - 1) / 26);
  }
  return out;
}

function parseCellRef(ref) {
  const match = String(ref || "").trim().match(/^\$?([A-Za-z]{1,3})\$?([1-9][0-9]*)$/);
  if (!match) return null;
  const col = colLettersToIndex(match[1]);
  const row = Number.parseInt(match[2], 10);
  if (col < 0 || col > MAX_XLSX_COL || !Number.isInteger(row) || row < 1 || row > MAX_XLSX_ROW) return null;
  return { col, row, canonical: `${colIndexToLetters(col)}${row}` };
}

function expandCellRange(startRef, endRef) {
  const start = parseCellRef(startRef);
  const end = parseCellRef(endRef);
  if (!start || !end) return [];
  const minCol = Math.min(start.col, end.col);
  const maxCol = Math.max(start.col, end.col);
  const minRow = Math.min(start.row, end.row);
  const maxRow = Math.max(start.row, end.row);
  const refs = [];
  if ((maxCol - minCol + 1) * (maxRow - minRow + 1) > 10_000) {
    throw makeHostError("Formula cell range exceeds 10,000 cells.", "ERR_FORMULA_RANGE_TOO_LARGE");
  }
  for (let r = minRow; r <= maxRow; r += 1) {
    for (let c = minCol; c <= maxCol; c += 1) {
      refs.push(`${colIndexToLetters(c)}${r}`);
    }
  }
  return refs;
}

// ---------------------------------------------------------------------------
// Formula Evaluator (safe, deterministic, cycle-protected, no eval/Function)
// ---------------------------------------------------------------------------

function parseArithmeticExpression(expr, maxDepth = MAX_FORMULA_DEPTH) {
  const src = String(expr || "");
  if (!src || src.length > MAX_FORMULA_LENGTH) return Number.NaN;
  const tokens = [];
  let i = 0;
  let openParens = 0;
  while (i < src.length) {
    const ch = src[i];
    if (/\s/.test(ch)) { i += 1; continue; }
    if ("+-*/()".includes(ch)) {
      if (ch === "(") {
        openParens += 1;
        if (openParens > maxDepth) return Number.NaN;
      } else if (ch === ")") {
        openParens -= 1;
        if (openParens < 0) return Number.NaN;
      }
      tokens.push({ type: "op", value: ch });
      i += 1;
      continue;
    }
    if ((ch >= "0" && ch <= "9") || ch === ".") {
      let end = i + 1;
      let hasDigit = ch >= "0" && ch <= "9";
      while (end < src.length && ((src[end] >= "0" && src[end] <= "9") || src[end] === ".")) {
        if (src[end] >= "0" && src[end] <= "9") hasDigit = true;
        end += 1;
      }
      if (hasDigit && end < src.length && (src[end] === "e" || src[end] === "E")) {
        let expEnd = end + 1;
        if (expEnd < src.length && (src[expEnd] === "+" || src[expEnd] === "-")) expEnd += 1;
        const expDigitsStart = expEnd;
        while (expEnd < src.length && src[expEnd] >= "0" && src[expEnd] <= "9") expEnd += 1;
        if (expEnd === expDigitsStart) return Number.NaN;
        end = expEnd;
      }
      const num = Number(src.slice(i, end));
      if (!Number.isFinite(num)) return Number.NaN;
      tokens.push({ type: "num", value: num });
      i = end;
      continue;
    }
    return Number.NaN;
  }
  if (openParens !== 0 || tokens.length === 0) return Number.NaN;
  let pos = 0;
  const peek = () => tokens[pos];
  const consume = () => tokens[pos++];
  const parseExpr = (depth) => {
    if (depth > maxDepth) return Number.NaN;
    let left = parseTerm(depth + 1);
    while (peek() && (peek().value === "+" || peek().value === "-")) {
      const op = consume().value;
      const right = parseTerm(depth + 1);
      left = op === "+" ? left + right : left - right;
    }
    return left;
  };
  const parseTerm = (depth) => {
    if (depth > maxDepth) return Number.NaN;
    let left = parseFactor(depth + 1);
    while (peek() && (peek().value === "*" || peek().value === "/")) {
      const op = consume().value;
      const right = parseFactor(depth + 1);
      if (op === "/") {
        if (Number.isNaN(left) || Number.isNaN(right)) return Number.NaN;
        if (right === 0) throw makeHostError("Division by zero.", "ERR_FORMULA_DIV_ZERO");
        left /= right;
      } else left *= right;
    }
    return left;
  };
  const parseFactor = (depth) => {
    if (depth > maxDepth) return Number.NaN;
    const tok = peek();
    if (!tok) return Number.NaN;
    if (tok.type === "op" && (tok.value === "+" || tok.value === "-")) {
      consume();
      const val = parseFactor(depth + 1);
      return tok.value === "-" ? -val : val;
    }
    if (tok.type === "op" && tok.value === "(") {
      consume();
      const inner = parseExpr(depth + 1);
      if (!peek() || peek().value !== ")") return Number.NaN;
      consume();
      return inner;
    }
    if (tok.type === "num") {
      consume();
      return tok.value;
    }
    return Number.NaN;
  };
  const value = parseExpr(0);
  return pos === tokens.length ? value : Number.NaN;
}

function splitTopLevelArgs(argStr) {
  const args = [];
  let depth = 0;
  let inQuote = false;
  let quoteChar = "";
  let current = "";
  for (let i = 0; i < argStr.length; i += 1) {
    const ch = argStr[i];
    if (inQuote) {
      current += ch;
      if (ch === quoteChar) {
        if (argStr[i + 1] === quoteChar) {
          current += argStr[i + 1];
          i += 1;
          continue;
        }
        inQuote = false;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      inQuote = true;
      quoteChar = ch;
      current += ch;
    } else if (ch === "(") {
      depth += 1;
      current += ch;
    } else if (ch === ")") {
      depth = Math.max(0, depth - 1);
      current += ch;
    } else if (ch === "," && depth === 0) {
      args.push(current.trim());
      current = "";
    } else {
      current += ch;
    }
  }
  if (current.trim() !== "" || args.length > 0) args.push(current.trim());
  return args;
}

const DECIMAL_NUMBER_STRING_RE = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;

// Match Excel numeric string coercion: accept decimal/scientific strings only and
// reject JavaScript-only radixes ("0x10", "0b10", "0o10", "0XFF", etc.).
function parseDecimalNumberString(raw) {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!DECIMAL_NUMBER_STRING_RE.test(trimmed)) return null;
  const parsed = Number(trimmed);
  return Number.isFinite(parsed) ? parsed : null;
}

function getExactNumericSourceText(rawText, val) {
  if (typeof rawText !== "string" || typeof val !== "number" || !Number.isFinite(val)) return null;
  const parsed = parseDecimalNumberString(rawText);
  if (parsed === null || parsed !== val) return null;
  return rawText;
}

const MAX_FORMULA_STRING_LENGTH = 32_767;
const FORMULA_TEXT_COLLATOR = new Intl.Collator("en-US", { sensitivity: "accent" });
const FORMULA_ERROR_LITERAL_LIST = ["#DIV/0!", "#VALUE!", "#REF!", "#NAME?", "#NUM!", "#NULL!", "#N/A"];

function matchFormulaErrorLiteral(text, start) {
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

// Exact decimal scaling for Excel ROUND (half away from zero) so binary float
// representations like 1.005, 2.675, and -1.005 round without scaling drift.
// Operates on the IEEE-754 double value (matching Excel's 15-significant-digit
// numeric precision); >15-digit `numericSourceText` is preserved for raw cell
// round-trip/export only and is NOT fed into ROUND.
function roundExcelDecimal(val, rawDigits = 0) {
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

  let roundedDigits;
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

function evaluateWorkbookFormulas(workbook) {
  // Codex 906573.57e7fbe8f9.js, resolveFormulaSheetName: first name in workbook order, never a sheet ID.
  const sheetByName = new Map();
  for (const sheet of workbook.sheets) {
    const name = sheet.name.toUpperCase();
    if (!sheetByName.has(name)) sheetByName.set(name, sheet);
  }
  const cache = new Map();
  const exactCache = new Map();
  const visiting = new Set();
  let lastExact = null;
  let computedWithOp = false;

  const resolveSheetAndRef = (rawToken, currentSheet) => {
    const trimmed = rawToken.trim();
    let bangIndex = -1;
    if (trimmed.startsWith("'")) {
      let i = 1;
      while (i < trimmed.length) {
        if (trimmed[i] === "'") {
          if (trimmed[i + 1] === "'") {
            i += 2;
            continue;
          }
          if (trimmed[i + 1] === "!") {
            bangIndex = i + 1;
          }
          break;
        }
        i += 1;
      }
    } else {
      bangIndex = trimmed.indexOf("!");
    }
    if (bangIndex > 0) {
      const rawSheet = trimmed.slice(0, bangIndex);
      const sheetName = (rawSheet.startsWith("'") && rawSheet.endsWith("'")
        ? rawSheet.slice(1, -1).replace(/''/g, "'")
        : rawSheet
      ).trim();
      const refPart = trimmed.slice(bangIndex + 1).trim();
      const targetSheet = sheetName ? (sheetByName.get(sheetName.toUpperCase()) || null) : null;
      return { sheet: targetSheet, ref: refPart };
    }
    return { sheet: currentSheet, ref: trimmed };
  };

  const FORMULA_ERRORS = new Set([...OOXML_ERROR_VALUES, "#CYCLE!", "#LIMIT!", "#ERROR!"]);
  const isFormulaError = (val) => typeof val === "string" && FORMULA_ERRORS.has(val);

  // Arithmetic coercion matching Excel: empty cells (null/undefined) coerce to 0,
  // decimal numeric strings coerce to their numeric value, booleans coerce to 1/0,
  // and non-numeric strings (including "", whitespace, and JS hex/bin/oct strings) yield null (#VALUE!).
  const toArithmeticNumber = (raw) => {
    if (raw === null || raw === undefined) return 0;
    if (typeof raw === "number") return Number.isFinite(raw) ? raw : null;
    if (typeof raw === "boolean") return raw ? 1 : 0;
    if (typeof raw === "string") return parseDecimalNumberString(raw);
    return null;
  };

  const formulaValueRank = (val) => {
    if (typeof val === "number") return 0;
    if (typeof val === "string") return 1;
    if (typeof val === "boolean") return 2;
    return 1;
  };

  const compareFormulaValues = (left, op, right) => {
    // Excel/OOXML uncoerced empty-cell equality: a direct empty cell reference (null)
    // compares equal to "", 0, FALSE, or another empty cell, while standalone =Z99 still yields 0.
    let lhs = left;
    let rhs = right;
    if (lhs == null && rhs == null) {
      lhs = "";
      rhs = "";
    } else if (lhs == null) {
      lhs = typeof rhs === "string" ? "" : (typeof rhs === "boolean" ? false : 0);
    } else if (rhs == null) {
      rhs = typeof lhs === "string" ? "" : (typeof lhs === "boolean" ? false : 0);
    }
    const leftRank = formulaValueRank(lhs);
    const rightRank = formulaValueRank(rhs);
    let cmp;
    if (leftRank !== rightRank) {
      // Excel type-rank ordering: number (0) < text (1) < boolean (2).
      cmp = leftRank - rightRank;
    } else if (leftRank === 0) {
      cmp = lhs < rhs ? -1 : (lhs > rhs ? 1 : 0);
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
  };

  // Upstream VVgb (908223.3c5679e262.js): null/undefined -> false (via ?? 0),
  // boolean -> itself, number -> n !== 0, string -> exact untrimmed case-insensitive
  // "TRUE"/"FALSE" only, any other string -> #VALUE!.
  const coerceIfCondition = (raw) => {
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
  };

  // Match Excel/client: only double-quoted string literals are valid; single quotes
  // are reserved for sheet names (e.g., 'Sheet 1'!A1) and rejected as literals.
  const isSingleQuotedLiteral = (text) => {
    if (text.length < 2) return false;
    if (text[0] !== '"' || text[text.length - 1] !== '"') return false;
    for (let i = 1; i < text.length - 1; i += 1) {
      if (text[i] === '"') {
        if (text[i + 1] === '"') {
          i += 1;
          continue;
        }
        return false;
      }
    }
    return true;
  };

  const findTopLevelComparison = (expr) => {
    let parenDepth = 0;
    let inQuote = false;
    let quoteChar = "";
    let lastMatch = null;
    for (let i = 0; i < expr.length; i += 1) {
      const ch = expr[i];
      if (inQuote) {
        if (ch === quoteChar) {
          if (expr[i + 1] === quoteChar) {
            i += 1;
            continue;
          }
          inQuote = false;
        }
        continue;
      }
      if (ch === '"' || ch === "'") {
        inQuote = true;
        quoteChar = ch;
        continue;
      }
      const errLiteral = matchFormulaErrorLiteral(expr, i);
      if (errLiteral) {
        i += errLiteral.length - 1;
        continue;
      }
      if (ch === "(") {
        parenDepth += 1;
        continue;
      }
      if (ch === ")") {
        parenDepth = Math.max(0, parenDepth - 1);
        continue;
      }
      if (parenDepth === 0) {
        const two = expr.slice(i, i + 2);
        if (two === ">=" || two === "<=" || two === "<>" || two === "!=") {
          lastMatch = { index: i, op: two, len: 2 };
          i += 1;
          continue;
        }
        if (ch === "=" || ch === ">" || ch === "<") {
          lastMatch = { index: i, op: ch, len: 1 };
        }
      }
    }
    if (!lastMatch) return null;
    const left = expr.slice(0, lastMatch.index).trim();
    const right = expr.slice(lastMatch.index + lastMatch.len).trim();
    if (!left || !right) return null;
    return { left, op: lastMatch.op, right };
  };

  const evaluateCell = (sheet, cellId, depth = 0) => {
    if (depth > MAX_FORMULA_DEPTH) return "#ERROR!";
    const canonical = parseCellRef(cellId)?.canonical || cellId.toUpperCase();
    const cacheKey = `${sheet.id}!${canonical}`;
    if (cache.has(cacheKey)) return cache.get(cacheKey);
    if (visiting.has(cacheKey)) return "#CYCLE!";
    const cell = sheet.cells[canonical];
    if (!cell) return null;
    if (typeof cell.formula !== "string" || !cell.formula.trim().startsWith("=")) {
      cache.set(cacheKey, cell.value ?? null);
      exactCache.set(cacheKey, getExactNumericSourceText(cell.numericSourceText, cell.value));
      return cell.value ?? null;
    }
    if (cell.formula.length > MAX_FORMULA_LENGTH) {
      cell.computed = "#ERROR!";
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
      let computed = evaluateFormulaString(cell.formula.trim().slice(1), sheet, depth + 1);
      const exactCandidate = getExactNumericSourceText(lastExact, computed);
      if (
        computedWithOp
        && typeof computed === "number"
        && Number.isFinite(computed)
        && exactCandidate === null
        && !Number.isInteger(computed)
      ) {
        // Match client & Excel's 15-significant-digit floating-point precision (cleans 0.1+0.2 -> 0.3
        // without truncating small scientific-notation values like 1e-12+1e-12 -> 2e-12).
        computed = Number(computed.toPrecision(15));
      }
      cell.computed = computed;
      cache.set(cacheKey, computed);
      exactCache.set(cacheKey, getExactNumericSourceText(exactCandidate, computed));
      return computed;
    } catch (error) {
      const safeErr = error?.code === "ERR_FORMULA_RANGE_TOO_LARGE"
        ? "#LIMIT!"
        : error?.code === "ERR_FORMULA_DIV_ZERO"
          ? "#DIV/0!"
          : "#ERROR!";
      cell.computed = safeErr;
      cache.set(cacheKey, safeErr);
      exactCache.set(cacheKey, null);
      return safeErr;
    } finally {
      visiting.delete(cacheKey);
      lastExact = outerLastExact;
      computedWithOp = outerComputedWithOp;
    }
  };

  const SHEET_PREFIX_SRC = "(?:'(?:[^']|'')*'|[A-Za-z0-9_$]+)!\\s*";
  const CELL_REF_SRC = "\\$?[A-Za-z]{1,3}\\$?[1-9][0-9]*";
  const RANGE_ARG_RE = new RegExp(`^(?:${SHEET_PREFIX_SRC})?${CELL_REF_SRC}:${CELL_REF_SRC}$`);
  const SINGLE_REF_ARG_RE = new RegExp(`^(?:${SHEET_PREFIX_SRC})?${CELL_REF_SRC}$`);

  // Pure syntax validator mirroring client validateComparisonSyntax so unchosen IF
  // branches and skipped aggregate args fail with #ERROR! on malformed syntax
  // without evaluating cells, checking sheet/function existence, or dividing by zero.
  const validateFormulaSyntax = (rawExpr, depth = 0) => {
    if (depth > MAX_FORMULA_DEPTH) return false;
    const expr = String(rawExpr ?? "").trim();
    if (!expr || expr.length > MAX_FORMULA_LENGTH) return false;
    const tokens = [];
    let ti = 0;
    while (ti < expr.length) {
      const ch = expr[ti];
      if (/\s/.test(ch)) { ti += 1; continue; }
      if (ch === '"') {
        let end = ti + 1;
        while (end < expr.length) {
          if (expr[end] === '"') {
            if (expr[end + 1] === '"') { end += 2; continue; }
            break;
          }
          end += 1;
        }
        if (end >= expr.length) return false;
        tokens.push({ type: "str" });
        ti = end + 1;
        continue;
      }
      if (ch === "'") {
        let end = ti + 1;
        while (end < expr.length) {
          if (expr[end] === "'") {
            if (expr[end + 1] === "'") { end += 2; continue; }
            break;
          }
          end += 1;
        }
        if (end >= expr.length || expr[end + 1] !== "!") return false;
        tokens.push({ type: "sheet" });
        ti = end + 2;
        continue;
      }
      if ((ch >= "0" && ch <= "9") || (ch === "." && ti + 1 < expr.length && expr[ti + 1] >= "0" && expr[ti + 1] <= "9")) {
        let end = ti + 1;
        while (end < expr.length && ((expr[end] >= "0" && expr[end] <= "9") || expr[end] === ".")) end += 1;
        if (end < expr.length && (expr[end] === "e" || expr[end] === "E")) {
          let expEnd = end + 1;
          if (expEnd < expr.length && (expr[expEnd] === "+" || expr[expEnd] === "-")) expEnd += 1;
          const expDigitsStart = expEnd;
          while (expEnd < expr.length && expr[expEnd] >= "0" && expr[expEnd] <= "9") expEnd += 1;
          if (expEnd === expDigitsStart) return false;
          end = expEnd;
        }
        const num = Number(expr.slice(ti, end));
        if (!Number.isFinite(num)) return false;
        tokens.push({ type: "num" });
        ti = end;
        continue;
      }
      if (/[A-Za-z_$]/.test(ch)) {
        let end = ti + 1;
        while (end < expr.length && /[A-Za-z0-9_$]/.test(expr[end])) end += 1;
        const word = expr.slice(ti, end);
        if (expr[end] === "!" && expr[end + 1] !== "=") {
          tokens.push({ type: "sheet" });
          ti = end + 1;
        } else {
          tokens.push({ type: "ident", value: word });
          ti = end;
        }
        continue;
      }
      const errLiteral = matchFormulaErrorLiteral(expr, ti);
      if (errLiteral) {
        tokens.push({ type: "err" });
        ti += errLiteral.length;
        continue;
      }
      const two = expr.slice(ti, ti + 2);
      if (two === "<=" || two === ">=" || two === "<>" || two === "!=") {
        tokens.push({ type: "op", value: two });
        ti += 2;
        continue;
      }
      if ("+-*/(),:=<>&".includes(ch)) {
        tokens.push({ type: "op", value: ch });
        ti += 1;
        continue;
      }
      return false;
    }
    if (tokens.length === 0) return false;

    let pos = 0;
    const validateComparison = (d) => {
      if (d > MAX_FORMULA_DEPTH) return false;
      if (!validateConcat(d + 1)) return false;
      while (pos < tokens.length) {
        const cur = tokens[pos];
        if (cur.type !== "op" || !["=", "<>", "!=", "<", "<=", ">", ">="].includes(cur.value)) break;
        pos += 1;
        if (!validateConcat(d + 1)) return false;
      }
      return true;
    };
    const validateConcat = (d) => {
      if (d > MAX_FORMULA_DEPTH) return false;
      if (!validateAddSub(d + 1)) return false;
      while (pos < tokens.length && tokens[pos].type === "op" && tokens[pos].value === "&") {
        pos += 1;
        if (!validateAddSub(d + 1)) return false;
      }
      return true;
    };
    const validateAddSub = (d) => {
      if (d > MAX_FORMULA_DEPTH) return false;
      if (!validateMulDiv(d + 1)) return false;
      while (pos < tokens.length && tokens[pos].type === "op" && (tokens[pos].value === "+" || tokens[pos].value === "-")) {
        pos += 1;
        if (!validateMulDiv(d + 1)) return false;
      }
      return true;
    };
    const validateMulDiv = (d) => {
      if (d > MAX_FORMULA_DEPTH) return false;
      if (!validateUnary(d + 1)) return false;
      while (pos < tokens.length && tokens[pos].type === "op" && (tokens[pos].value === "*" || tokens[pos].value === "/")) {
        pos += 1;
        if (!validateUnary(d + 1)) return false;
      }
      return true;
    };
    const validateUnary = (d) => {
      if (d > MAX_FORMULA_DEPTH) return false;
      if (pos < tokens.length && tokens[pos].type === "op" && (tokens[pos].value === "+" || tokens[pos].value === "-")) {
        pos += 1;
        return validateUnary(d + 1);
      }
      return validatePrimary(d + 1);
    };
    const validatePrimary = (d) => {
      if (d > MAX_FORMULA_DEPTH) return false;
      const tok = tokens[pos];
      if (!tok) return false;
      if (tok.type === "num" || tok.type === "str" || tok.type === "err") {
        pos += 1;
        return true;
      }
      if (tok.type === "op" && tok.value === "(") {
        pos += 1;
        if (!validateComparison(d + 1)) return false;
        if (!tokens[pos] || tokens[pos].type !== "op" || tokens[pos].value !== ")") return false;
        pos += 1;
        return true;
      }
      if (tok.type === "sheet") {
        pos += 1;
        const cellTok = tokens[pos];
        if (!cellTok || cellTok.type !== "ident") return false;
        pos += 1;
        return true;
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
              if (!validateComparison(d + 1)) return false;
              if (tokens[pos]?.type === "op" && tokens[pos].value === ",") {
                pos += 1;
              } else {
                break;
              }
            }
            if (!tokens[pos] || tokens[pos].type !== "op" || tokens[pos].value !== ")") return false;
            pos += 1;
            return true;
          }
          const isAggregateFn = ["SUM", "AVERAGE", "AVG", "MIN", "MAX", "COUNT", "COUNTA"].includes(upper);
          while (pos < tokens.length && !(tokens[pos].type === "op" && tokens[pos].value === ")")) {
            if (isAggregateFn && tokens[pos]?.type === "op" && tokens[pos].value === ",") {
              pos += 1;
              continue;
            }
            const savePos = pos;
            if (tokens[pos]?.type === "sheet") pos += 1;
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
              if (!validateComparison(d + 1)) return false;
            }
            if (tokens[pos]?.type === "op" && tokens[pos].value === ",") {
              pos += 1;
              if (!isAggregateFn && tokens[pos]?.type === "op" && tokens[pos].value === ")") {
                return false;
              }
            } else {
              break;
            }
          }
          if (!tokens[pos] || tokens[pos].type !== "op" || tokens[pos].value !== ")") return false;
          pos += 1;
          return true;
        }
        return true;
      }
      return false;
    };
    return validateComparison(depth + 1) && pos === tokens.length;
  };

  const collectNumericArgs = (argList, sheet, depth, ignoreDirectText = false) => {
    const nums = [];
    let firstError = null;
    const recordError = (err) => {
      if (err === "#ERROR!") return err;
      if (firstError === null) firstError = err;
      return null;
    };
    for (const arg of argList) {
      const trimmed = arg.trim();
      if (!trimmed) continue;
      if (RANGE_ARG_RE.test(trimmed)) {
        const { sheet: rangeSheet, ref: rangeExpr } = resolveSheetAndRef(trimmed, sheet);
        if (!rangeSheet) {
          recordError("#REF!");
          continue;
        }
        const [startRef, endRef] = rangeExpr.split(":");
        if (!parseCellRef(startRef) || !parseCellRef(endRef)) {
          return { error: "#ERROR!" };
        }
        let expanded;
        try {
          expanded = expandCellRange(startRef, endRef);
        } catch (err) {
          recordError(err?.code === "ERR_FORMULA_RANGE_TOO_LARGE" ? "#LIMIT!" : "#REF!");
          continue;
        }
        for (const ref of expanded) {
          const val = evaluateCell(rangeSheet, ref, depth + 1);
          if (isFormulaError(val)) {
            const fatal = recordError(val);
            if (fatal) return { error: fatal };
            break;
          }
          // Excel ignores text (including numeric strings), booleans, and blanks in ranges.
          if (typeof val === "number" && Number.isFinite(val)) nums.push(val);
        }
      } else if (SINGLE_REF_ARG_RE.test(trimmed)) {
        const { sheet: refSheet, ref: refPart } = resolveSheetAndRef(trimmed, sheet);
        if (!refSheet) {
          recordError("#REF!");
          continue;
        }
        const parsedRef = parseCellRef(refPart);
        if (!parsedRef) {
          recordError(trimmed.includes("!") ? "#REF!" : "#NAME?");
          continue;
        }
        const val = evaluateCell(refSheet, parsedRef.canonical, depth + 1);
        if (isFormulaError(val)) {
          const fatal = recordError(val);
          if (fatal) return { error: fatal };
          continue;
        }
        // Excel ignores text (including numeric strings), booleans, and blanks in cell references.
        if (typeof val === "number" && Number.isFinite(val)) nums.push(val);
      } else {
        if (!validateFormulaSyntax(trimmed, depth + 1)) {
          return { error: "#ERROR!" };
        }
        const val = evaluateFormulaString(trimmed, sheet, depth + 1, true);
        if (isFormulaError(val)) {
          const fatal = recordError(val);
          if (fatal) return { error: fatal };
          continue;
        }
        if (typeof val === "number" && Number.isFinite(val)) nums.push(val);
        else if (typeof val === "boolean") nums.push(val ? 1 : 0);
        else if (typeof val === "string") {
          const parsed = parseDecimalNumberString(val);
          if (parsed !== null) nums.push(parsed);
          else if (!ignoreDirectText) recordError("#VALUE!");
        }
      }
    }
    if (firstError !== null) return { error: firstError };
    return { nums };
  };

  // Upstream IHdO.Y / IHdO.j (908223.3c5679e262.js): count every non-null value
  // across ranges, single refs, literals, and MissingArg slots (undefined !== null).
  // Empty strings, whitespace strings, booleans, 0, and errors are all counted without
  // propagating runtime errors; #LIMIT! and syntax #ERROR! still propagate.
  const collectCountAArgs = (argList, sheet, depth) => {
    let count = 0;
    let firstError = null;
    for (const arg of argList) {
      const trimmed = arg.trim();
      if (!trimmed) {
        // Explicit MissingArg slot (e.g. COUNTA(1,,2), COUNTA(1,), COUNTA(,)):
        // upstream E9Ea.x returns undefined, and IHdO.j checks null !== value.
        count += 1;
        continue;
      }
      if (RANGE_ARG_RE.test(trimmed)) {
        const { sheet: rangeSheet, ref: rangeExpr } = resolveSheetAndRef(trimmed, sheet);
        if (!rangeSheet) {
          count += 1;
          continue;
        }
        const [startRef, endRef] = rangeExpr.split(":");
        if (!parseCellRef(startRef) || !parseCellRef(endRef)) {
          return { error: "#ERROR!" };
        }
        let expanded;
        try {
          expanded = expandCellRange(startRef, endRef);
        } catch (err) {
          if (err?.code === "ERR_FORMULA_RANGE_TOO_LARGE") {
            if (firstError === null) firstError = "#LIMIT!";
          } else {
            count += 1;
          }
          continue;
        }
        for (const ref of expanded) {
          const val = evaluateCell(rangeSheet, ref, depth + 1);
          if (val !== null && val !== undefined) count += 1;
        }
      } else if (SINGLE_REF_ARG_RE.test(trimmed)) {
        const { sheet: refSheet, ref: refPart } = resolveSheetAndRef(trimmed, sheet);
        if (!refSheet) {
          count += 1;
          continue;
        }
        const parsedRef = parseCellRef(refPart);
        if (!parsedRef) {
          count += 1;
          continue;
        }
        const val = evaluateCell(refSheet, parsedRef.canonical, depth + 1);
        if (val !== null && val !== undefined) count += 1;
      } else {
        if (!validateFormulaSyntax(trimmed, depth + 1)) {
          return { error: "#ERROR!" };
        }
        const val = evaluateFormulaString(trimmed, sheet, depth + 1, true);
        if (val === "#LIMIT!") {
          if (firstError === null) firstError = "#LIMIT!";
          continue;
        }
        if (val !== null && val !== undefined) count += 1;
      }
    }
    if (firstError !== null) return { error: firstError };
    return { count };
  };

  const evaluateCondition = (condExpr, sheet, depth) => {
    if (depth > MAX_FORMULA_DEPTH) return "#ERROR!";
    const expr = String(condExpr || "").trim();
    const comparison = findTopLevelComparison(expr);
    if (!comparison) {
      const val = evaluateFormulaString(expr, sheet, depth + 1, true);
      return isFormulaError(val) ? val : coerceIfCondition(val);
    }
    const left = evaluateFormulaString(comparison.left, sheet, depth + 1, true);
    const right = evaluateFormulaString(comparison.right, sheet, depth + 1, true);
    if (isFormulaError(left)) return left;
    if (isFormulaError(right)) return right;
    return compareFormulaValues(left, comparison.op, right);
  };

  const invokeBuiltinFunction = (fnName, rawArgs, sheet, depth) => {
    const args = splitTopLevelArgs(rawArgs);
    if (fnName === "IF") {
      // Upstream 243078.578606fbf8.js @25900 parses IF with arbitrary arg count and MissingArg.
      // Upstream 908223.3c5679e262.js @1152471 (ehvA.h): arity < 2 or > 3 returns #VALUE!.
      // Empty condition arg is MissingArg -> undefined -> VVgb.IF(undefined,1,2) -> false (0 !== 0).
      for (const arg of args) {
        if (arg !== "" && !validateFormulaSyntax(arg, depth + 1)) return "#ERROR!";
      }
      if (args.length < 2 || args.length > 3) return "#VALUE!";
      const cond = args[0] === "" ? false : evaluateCondition(args[0], sheet, depth + 1);
      if (isFormulaError(cond)) return cond;
      if (cond) return args[1] === "" ? 0 : evaluateFormulaString(args[1], sheet, depth + 1);
      if (args[2] === undefined) return false;
      return args[2] === "" ? 0 : evaluateFormulaString(args[2], sheet, depth + 1);
    }
    if (fnName === "COUNTA") {
      const { count, error } = collectCountAArgs(args, sheet, depth + 1);
      if (error) return error;
      return count;
    }
    if (["SUM", "AVERAGE", "AVG", "MIN", "MAX", "COUNT"].includes(fnName)) {
      const { nums, error } = collectNumericArgs(args, sheet, depth + 1, fnName === "COUNT");
      if (error) return error;
      if (fnName === "COUNT") return nums.length;
      if (nums.length === 0) return (fnName === "AVERAGE" || fnName === "AVG") ? "#DIV/0!" : 0;
      if (fnName === "SUM") return nums.reduce((a, b) => a + b, 0);
      if (fnName === "AVERAGE" || fnName === "AVG") return nums.reduce((a, b) => a + b, 0) / nums.length;
      if (fnName === "MIN") return Math.min(...nums);
      if (fnName === "MAX") return Math.max(...nums);
    }
    if (fnName === "ABS" || fnName === "ROUND") {
      const values = [];
      let firstError = null;
      const recordScalarValue = (val) => {
        if (isFormulaError(val)) {
          if (val === "#ERROR!") return "#ERROR!";
          if (firstError === null) firstError = val;
        } else if (toArithmeticNumber(val) === null && firstError === null) {
          firstError = "#VALUE!";
        }
        values.push(val);
        return null;
      };
      for (const arg of args) {
        const trimmed = arg.trim();
        if (!trimmed) return "#ERROR!";
        if (RANGE_ARG_RE.test(trimmed)) {
          const { sheet: rangeSheet, ref: rangeExpr } = resolveSheetAndRef(trimmed, sheet);
          const [startRef, endRef] = rangeExpr.split(":");
          const startParsed = parseCellRef(startRef);
          const endParsed = parseCellRef(endRef);
          if (!startParsed || !endParsed) {
            return "#ERROR!";
          }
          if (!rangeSheet) {
            if (firstError === null) firstError = "#REF!";
            values.push(null);
            continue;
          }
          if (startParsed.canonical !== endParsed.canonical) {
            // Excel non-array scalar functions reject multi-cell ranges with #VALUE!.
            if (firstError === null) firstError = "#VALUE!";
            values.push(null);
            continue;
          }
          const val = evaluateCell(rangeSheet, startParsed.canonical, depth + 1);
          const fatal = recordScalarValue(val);
          if (fatal) return fatal;
        } else {
          if (!validateFormulaSyntax(trimmed, depth + 1)) return "#ERROR!";
          const val = evaluateFormulaString(trimmed, sheet, depth + 1, true);
          const fatal = recordScalarValue(val);
          if (fatal) return fatal;
        }
      }
      if (fnName === "ABS" && values.length !== 1) return "#ERROR!";
      if (fnName === "ROUND" && values.length !== 2) return "#ERROR!";
      if (firstError !== null) return firstError;
      const num = toArithmeticNumber(values[0]);
      if (num === null) return "#VALUE!";
      if (fnName === "ABS") return Math.abs(num);
      const digits = toArithmeticNumber(values[1]);
      if (digits === null) return "#VALUE!";
      return roundExcelDecimal(num, digits);
    }
    return "#NAME?";
  };

  // Balanced-parenthesis scan to evaluate arbitrary compound function expressions like
  // `=SUM(D1:D2)+SUM(D1:D2)` or `=SUM(A1:A2)*2 + AVERAGE(B1:B2)`.
  const findTopLevelFunctionCalls = (expr) => {
    const calls = [];
    let i = 0;
    let inQuote = false;
    let quoteChar = "";
    while (i < expr.length) {
      const ch = expr[i];
      if (inQuote) {
        if (ch === quoteChar) {
          if (expr[i + 1] === quoteChar) {
            i += 2;
            continue;
          }
          inQuote = false;
        }
        i += 1;
        continue;
      }
      if (ch === '"' || ch === "'") {
        inQuote = true;
        quoteChar = ch;
        i += 1;
        continue;
      }
      if (/[A-Za-z_$]/.test(ch)) {
        const start = i;
        let endName = i + 1;
        while (endName < expr.length && /[A-Za-z0-9_$]/.test(expr[endName])) endName += 1;
        if (expr[endName] === "(") {
          let pDepth = 1;
          let j = endName + 1;
          let q = false;
          let qc = "";
          while (j < expr.length && pDepth > 0) {
            const c = expr[j];
            if (q) {
              if (c === qc) {
                if (expr[j + 1] === qc) {
                  j += 2;
                  continue;
                }
                q = false;
              }
            } else if (c === '"' || c === "'") {
              q = true;
              qc = c;
            } else if (c === "(") {
              pDepth += 1;
            } else if (c === ")") {
              pDepth -= 1;
            }
            j += 1;
          }
          if (pDepth === 0) {
            calls.push({
              start,
              end: j,
              name: expr.slice(start, endName).toUpperCase(),
              rawArgs: expr.slice(endName + 1, j - 1),
            });
            i = j;
            continue;
          }
        }
        i = endName;
        continue;
      }
      i += 1;
    }
    return calls;
  };

  const isWrappedInMatchingParens = (text) => {
    if (!text.startsWith("(") || !text.endsWith(")")) return false;
    let depthCount = 0;
    let inQuote = false;
    let quoteChar = "";
    for (let i = 0; i < text.length; i += 1) {
      const ch = text[i];
      if (inQuote) {
        if (ch === quoteChar) {
          if (text[i + 1] === quoteChar) {
            i += 1;
            continue;
          }
          inQuote = false;
        }
        continue;
      }
      if (ch === '"' || ch === "'") {
        inQuote = true;
        quoteChar = ch;
        continue;
      }
      if (ch === "(") depthCount += 1;
      else if (ch === ")") {
        depthCount -= 1;
        if (depthCount === 0 && i < text.length - 1) return false;
      }
    }
    return depthCount === 0;
  };

  const evaluateFormulaString = (rawExpr, sheet, depth = 0, preserveEmpty = false) => {
    lastExact = null;
    computedWithOp = false;
    if (depth > MAX_FORMULA_DEPTH) return "#ERROR!";
    const expr = String(rawExpr || "").trim();
    if (!expr) return "#ERROR!";
    if (expr.length > MAX_FORMULA_LENGTH) return "#ERROR!";
    if (isWrappedInMatchingParens(expr)) {
      const inner = expr.slice(1, -1).trim();
      if (inner) return evaluateFormulaString(inner, sheet, depth + 1, preserveEmpty);
    }
    if (isSingleQuotedLiteral(expr)) {
      return expr.slice(1, -1).replace(/""/g, '"');
    }
    if (/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(expr)) {
      const num = Number(expr);
      if (!Number.isFinite(num)) return "#ERROR!";
      if (String(num) !== expr) lastExact = expr;
      return num;
    }
    if (/^TRUE$/i.test(expr)) return true;
    if (/^FALSE$/i.test(expr)) return false;

    const comparison = findTopLevelComparison(expr);
    if (comparison) {
      const left = evaluateFormulaString(comparison.left, sheet, depth + 1, true);
      if (isFormulaError(left)) {
        lastExact = null;
        return left;
      }
      const right = evaluateFormulaString(comparison.right, sheet, depth + 1, true);
      if (isFormulaError(right)) {
        lastExact = null;
        return right;
      }
      lastExact = null;
      computedWithOp = true;
      return compareFormulaValues(left, comparison.op, right);
    }

    // Balanced single function call (preserves non-numeric return values and IF exact text)
    const calls = findTopLevelFunctionCalls(expr);
    if (calls.length === 1 && calls[0].start === 0 && calls[0].end === expr.length) {
      const fnResult = invokeBuiltinFunction(calls[0].name, calls[0].rawArgs, sheet, depth + 1);
      if (calls[0].name !== "IF") {
        lastExact = null;
        computedWithOp = true;
      }
      return fnResult;
    }

    // Single cell ref (optionally cross-sheet, supporting doubled single quotes & '!' inside quotes)
    const singleRefMatch = SINGLE_REF_ARG_RE.test(expr);
    if (singleRefMatch) {
      const { sheet: refSheet, ref } = resolveSheetAndRef(expr, sheet);
      if (!refSheet) return "#REF!";
      const parsedRef = parseCellRef(ref);
      if (!parsedRef) return expr.includes("!") ? "#REF!" : "#NAME?";
      const value = evaluateCell(refSheet, parsedRef.canonical, depth + 1);
      if (isFormulaError(value)) {
        lastExact = null;
        return value;
      }
      lastExact = exactCache.get(`${refSheet.id}!${parsedRef.canonical}`) || null;
      return value === null ? (preserveEmpty ? null : 0) : value;
    }

    // Tokenize and evaluate arithmetic expressions left-to-right so scientific literals are
    // never mis-parsed as cell references and mixed operand errors follow Excel order.
    lastExact = null;
    computedWithOp = true;
    const tokens = [];
    let ti = 0;
    let openParens = 0;
    while (ti < expr.length) {
      const ch = expr[ti];
      if (/\s/.test(ch)) { ti += 1; continue; }
      const two = expr.slice(ti, ti + 2);
      if (two === "<=" || two === ">=" || two === "<>" || two === "!=") {
        tokens.push({ type: "op", value: two });
        ti += 2;
        continue;
      }
      if ("+-*/()&=<>".includes(ch)) {
        if (ch === "(") {
          openParens += 1;
          if (openParens > MAX_FORMULA_DEPTH) return "#ERROR!";
        } else if (ch === ")") {
          openParens -= 1;
          if (openParens < 0) return "#ERROR!";
        }
        tokens.push({ type: "op", value: ch });
        ti += 1;
        continue;
      }
      const errLiteral = matchFormulaErrorLiteral(expr, ti);
      if (errLiteral) {
        tokens.push({ type: "err", value: errLiteral });
        ti += errLiteral.length;
        continue;
      }
      if (ch === '"') {
        let end = ti + 1;
        let str = "";
        while (end < expr.length) {
          if (expr[end] === '"') {
            if (expr[end + 1] === '"') {
              str += '"';
              end += 2;
              continue;
            }
            break;
          }
          str += expr[end];
          end += 1;
        }
        if (end >= expr.length) return "#ERROR!";
        tokens.push({ type: "str", value: str });
        ti = end + 1;
        continue;
      }
      if (ch === "'") {
        let end = ti + 1;
        let sheetName = "";
        while (end < expr.length) {
          if (expr[end] === "'") {
            if (expr[end + 1] === "'") {
              sheetName += "'";
              end += 2;
              continue;
            }
            break;
          }
          sheetName += expr[end];
          end += 1;
        }
        if (end >= expr.length || expr[end + 1] !== "!") return "#ERROR!";
        let refStart = end + 2;
        while (refStart < expr.length && /\s/.test(expr[refStart])) refStart += 1;
        let refEnd = refStart;
        while (refEnd < expr.length && /[A-Za-z0-9_$]/.test(expr[refEnd])) refEnd += 1;
        const refPart = expr.slice(refStart, refEnd);
        if (!refPart) return "#REF!";
        tokens.push({ type: "ref", sheetName, refPart });
        ti = refEnd;
        continue;
      }
      if ((ch >= "0" && ch <= "9") || (ch === "." && ti + 1 < expr.length && expr[ti + 1] >= "0" && expr[ti + 1] <= "9")) {
        let end = ti + 1;
        while (end < expr.length && ((expr[end] >= "0" && expr[end] <= "9") || expr[end] === ".")) end += 1;
        if (end < expr.length && (expr[end] === "e" || expr[end] === "E")) {
          let expEnd = end + 1;
          if (expEnd < expr.length && (expr[expEnd] === "+" || expr[expEnd] === "-")) expEnd += 1;
          const expDigitsStart = expEnd;
          while (expEnd < expr.length && expr[expEnd] >= "0" && expr[expEnd] <= "9") expEnd += 1;
          if (expEnd === expDigitsStart) return "#ERROR!";
          end = expEnd;
        }
        const num = Number(expr.slice(ti, end));
        if (!Number.isFinite(num)) return "#ERROR!";
        tokens.push({ type: "num", value: num });
        ti = end;
        continue;
      }
      if (/[A-Za-z_$]/.test(ch)) {
        let end = ti + 1;
        while (end < expr.length && /[A-Za-z0-9_$]/.test(expr[end])) end += 1;
        const word = expr.slice(ti, end);
        if (expr[end] === "!" && expr[end + 1] !== "=") {
          let refStart = end + 1;
          while (refStart < expr.length && /\s/.test(expr[refStart])) refStart += 1;
          let refEnd = refStart;
          while (refEnd < expr.length && /[A-Za-z0-9_$]/.test(expr[refEnd])) refEnd += 1;
          const refPart = expr.slice(refStart, refEnd);
          if (!refPart) return "#REF!";
          tokens.push({ type: "ref", sheetName: word, refPart });
          ti = refEnd;
          continue;
        }
        if (expr[end] === "(") {
          let pDepth = 1;
          let j = end + 1;
          let q = false;
          let qc = "";
          while (j < expr.length && pDepth > 0) {
            const c = expr[j];
            if (q) {
              if (c === qc) {
                if (expr[j + 1] === qc) {
                  j += 2;
                  continue;
                }
                q = false;
              }
            } else if (c === '"' || c === "'") {
              q = true;
              qc = c;
            } else if (c === "(") {
              pDepth += 1;
            } else if (c === ")") {
              pDepth -= 1;
            }
            j += 1;
          }
          if (pDepth !== 0) return "#ERROR!";
          tokens.push({ type: "fn", name: word.toUpperCase(), rawArgs: expr.slice(end + 1, j - 1) });
          ti = j;
          continue;
        }
        tokens.push({ type: "ident", value: word });
        ti = end;
        continue;
      }
      return "#ERROR!";
    }
    if (openParens !== 0 || tokens.length === 0) return "#ERROR!";

    let pos = 0;
    const peek = () => tokens[pos];
    const consume = () => tokens[pos++];
    const throwFormulaErr = (code) => {
      const err = new Error(code);
      err.formulaError = code;
      throw err;
    };
    const evalRuntimeRight = (fn) => {
      try {
        return { value: fn(), err: null };
      } catch (err) {
        if (err && typeof err.formulaError === "string" && err.formulaError !== "#ERROR!") {
          return { value: null, err: err.formulaError };
        }
        throw err;
      }
    };
    const coerceOperand = (val) => {
      if (isFormulaError(val)) throwFormulaErr(val);
      const num = toArithmeticNumber(val);
      if (num === null) throwFormulaErr("#VALUE!");
      return num;
    };
    const toConcatString = (val) => {
      if (val === null || val === undefined) return "";
      if (typeof val === "boolean") return val ? "TRUE" : "FALSE";
      return String(val);
    };
    const parseComparison = (d, pEmpty = false) => {
      if (d > MAX_FORMULA_DEPTH) throwFormulaErr("#ERROR!");
      let left = parseConcat(d + 1, true);
      let hasComparison = false;
      while (peek() && peek().type === "op" && ["=", "<>", "!=", "<", "<=", ">", ">="].includes(peek().value)) {
        hasComparison = true;
        const op = consume().value;
        const rightResult = evalRuntimeRight(() => parseConcat(d + 1, true));
        if (isFormulaError(left)) throwFormulaErr(left);
        if (rightResult.err !== null) throwFormulaErr(rightResult.err);
        if (isFormulaError(rightResult.value)) throwFormulaErr(rightResult.value);
        left = compareFormulaValues(left, op, rightResult.value);
      }
      return !hasComparison && left === null && !pEmpty ? 0 : left;
    };
    const parseConcat = (d, pEmpty = false) => {
      if (d > MAX_FORMULA_DEPTH) throwFormulaErr("#ERROR!");
      let left = parseAddSub(d + 1, pEmpty);
      while (peek() && peek().type === "op" && peek().value === "&") {
        consume();
        const rightResult = evalRuntimeRight(() => parseAddSub(d + 1, true));
        if (isFormulaError(left)) throwFormulaErr(left);
        if (rightResult.err !== null) throwFormulaErr(rightResult.err);
        if (isFormulaError(rightResult.value)) throwFormulaErr(rightResult.value);
        const combined = `${toConcatString(left)}${toConcatString(rightResult.value)}`;
        if (combined.length > MAX_FORMULA_STRING_LENGTH) throwFormulaErr("#LIMIT!");
        left = combined;
      }
      return left;
    };
    const parseAddSub = (d, pEmpty = false) => {
      if (d > MAX_FORMULA_DEPTH) throwFormulaErr("#ERROR!");
      let left = parseMulDiv(d + 1, pEmpty);
      while (peek() && peek().type === "op" && (peek().value === "+" || peek().value === "-")) {
        const op = consume().value;
        const rightResult = evalRuntimeRight(() => parseMulDiv(d + 1, false));
        const ln = coerceOperand(left);
        if (rightResult.err !== null) throwFormulaErr(rightResult.err);
        const rn = coerceOperand(rightResult.value);
        left = op === "+" ? ln + rn : ln - rn;
      }
      return left;
    };
    const parseMulDiv = (d, pEmpty = false) => {
      if (d > MAX_FORMULA_DEPTH) throwFormulaErr("#ERROR!");
      let left = parseUnary(d + 1, pEmpty);
      while (peek() && peek().type === "op" && (peek().value === "*" || peek().value === "/")) {
        const op = consume().value;
        const rightResult = evalRuntimeRight(() => parseUnary(d + 1, false));
        const ln = coerceOperand(left);
        if (rightResult.err !== null) throwFormulaErr(rightResult.err);
        const rn = coerceOperand(rightResult.value);
        if (op === "/" && rn === 0) throwFormulaErr("#DIV/0!");
        left = op === "*" ? ln * rn : ln / rn;
      }
      return left;
    };
    const parseUnary = (d, pEmpty = false) => {
      if (d > MAX_FORMULA_DEPTH) throwFormulaErr("#ERROR!");
      const tok = peek();
      if (tok && tok.type === "op" && (tok.value === "+" || tok.value === "-")) {
        consume();
        const val = coerceOperand(parseUnary(d + 1, false));
        return tok.value === "-" ? -val : val;
      }
      return parsePrimary(d + 1, pEmpty);
    };
    const parsePrimary = (d, pEmpty = false) => {
      if (d > MAX_FORMULA_DEPTH) throwFormulaErr("#ERROR!");
      const tok = peek();
      if (!tok) throwFormulaErr("#ERROR!");
      if (tok.type === "err") {
        consume();
        throwFormulaErr(tok.value);
      }
      if (tok.type === "op" && tok.value === "(") {
        consume();
        const inner = parseComparison(d + 1, pEmpty);
        if (!peek() || peek().type !== "op" || peek().value !== ")") throwFormulaErr("#ERROR!");
        consume();
        return inner;
      }
      if (tok.type === "num" || tok.type === "str") {
        consume();
        return tok.value;
      }
      if (tok.type === "fn") {
        consume();
        const fnVal = invokeBuiltinFunction(tok.name, tok.rawArgs, sheet, depth + 1);
        lastExact = null;
        computedWithOp = true;
        if (isFormulaError(fnVal)) throwFormulaErr(fnVal);
        return fnVal;
      }
      if (tok.type === "ref") {
        consume();
        const trimmedSheet = tok.sheetName.trim();
        const refSheet = trimmedSheet ? (sheetByName.get(trimmedSheet.toUpperCase()) || null) : null;
        if (!refSheet) throwFormulaErr("#REF!");
        const parsedRef = parseCellRef(tok.refPart);
        if (!parsedRef) throwFormulaErr("#REF!");
        const val = evaluateCell(refSheet, parsedRef.canonical, depth + 1);
        if (isFormulaError(val)) throwFormulaErr(val);
        return val === null ? (pEmpty ? null : 0) : val;
      }
      if (tok.type === "ident") {
        consume();
        if (/^(?:TRUE|FALSE)$/i.test(tok.value)) return /^TRUE$/i.test(tok.value);
        const parsedRef = parseCellRef(tok.value);
        if (!parsedRef) throwFormulaErr("#NAME?");
        const val = evaluateCell(sheet, parsedRef.canonical, depth + 1);
        if (isFormulaError(val)) throwFormulaErr(val);
        return val === null ? (pEmpty ? null : 0) : val;
      }
      throwFormulaErr("#ERROR!");
    };
    try {
      const value = parseComparison(0, true);
      if (pos !== tokens.length) return "#ERROR!";
      if (isFormulaError(value)) return value;
      if (typeof value === "number" && !Number.isFinite(value)) return "#ERROR!";
      if (value === null || value === undefined) return preserveEmpty ? null : 0;
      return value;
    } catch (err) {
      if (err && typeof err.formulaError === "string") return err.formulaError;
      throw err;
    }
  };

  for (const sheet of workbook.sheets) {
    for (const cellId of Object.keys(sheet.cells)) {
      const cell = sheet.cells[cellId];
      if (typeof cell.formula === "string" && cell.formula.trim().startsWith("=")) {
        cell.computed = evaluateCell(sheet, cellId);
        const canonical = parseCellRef(cellId)?.canonical || cellId.toUpperCase();
        const exactText = exactCache.get(`${sheet.id}!${canonical}`) || null;
        if (exactText !== null && getExactNumericSourceText(exactText, cell.computed) !== null) {
          cell.computedNumericText = exactText;
        } else {
          delete cell.computedNumericText;
        }
      } else {
        cell.computed = cell.value ?? null;
        delete cell.computedNumericText;
      }
    }
  }
}

// ---------------------------------------------------------------------------
// CRDT LWW Register helpers & Document State Engines
// ---------------------------------------------------------------------------

function compareClock(nextClock, nextActor, prevClock, prevActor) {
  if (nextClock !== prevClock) return nextClock > prevClock;
  return String(nextActor || "") >= String(prevActor || "");
}

function normalizeCrop(crop) {
  if (!crop || typeof crop !== "object") return null;
  const result = {};
  for (const key of CROP_KEYS) {
    if (crop[key] !== undefined) {
      const num = Number(crop[key]);
      if (!Number.isFinite(num) || num < 0 || num > 1) {
        throw makeHostError(`Invalid presentation crop.${key} value (expected 0..1).`, "ERR_INVALID_OP");
      }
      result[key] = num;
    }
  }
  return result;
}

function normalizeBorder(border) {
  if (!border || typeof border !== "object") return null;
  const style = typeof border.style === "string" ? border.style.trim().toLowerCase() : "solid";
  if (!SUPPORTED_BORDER_STYLES.has(style)) {
    throw makeHostError(`Unsupported border style: ${style}`, "ERR_INVALID_OP");
  }
  const width = border.width !== undefined ? Number(border.width) : 1;
  if (!Number.isFinite(width) || width < 0 || width > 64) {
    throw makeHostError("Border width must be between 0 and 64.", "ERR_INVALID_OP");
  }
  const color = typeof border.color === "string" && border.color.trim() ? border.color.trim().slice(0, 64) : "#000000";
  return { style, color, width };
}

function createInitialDocumentState(artifactType, initialState = null) {
  if (artifactType === "spreadsheet") {
    const sheets = Array.isArray(initialState?.sheets) && initialState.sheets.length > 0
      ? initialState.sheets.map((s, idx) => ({
        id: typeof s.id === "string" && s.id.trim() ? s.id.trim() : `sheet-${idx + 1}`,
        name: typeof s.name === "string" && s.name.trim() ? s.name.trim() : `Sheet${idx + 1}`,
        cells: s.cells && typeof s.cells === "object" ? { ...s.cells } : {},
        charts: Array.isArray(s.charts) ? [...s.charts] : [],
        objects: Array.isArray(s.objects) ? [...s.objects] : [],
        ...(s.columnWidths && typeof s.columnWidths === "object" ? { columnWidths: { ...s.columnWidths } } : {}),
        ...(s.rowHeights && typeof s.rowHeights === "object" ? { rowHeights: { ...s.rowHeights } } : {}),
        ...(Array.isArray(s.mergedCells) ? { mergedCells: [...s.mergedCells] } : {}),
        ...(s.freeze && typeof s.freeze === "object" ? { freeze: { ...s.freeze } } : {}),
      }))
      : [{ id: "sheet-1", name: "Sheet1", cells: {}, charts: [], objects: [] }];
    const state = { sheets, activeSheetId: sheets[0].id };
    evaluateWorkbookFormulas(state);
    return state;
  }
  if (artifactType === "presentation") {
    const slides = Array.isArray(initialState?.slides) && initialState.slides.length > 0
      ? initialState.slides.map((s, idx) => ({
        id: typeof s.id === "string" && s.id.trim() ? s.id.trim() : `slide-${idx + 1}`,
        background: sanitizeCssBackground(s.background),
        elements: Array.isArray(s.elements) ? [...s.elements] : [],
        speakerNotes: typeof s.speakerNotes === "string" ? s.speakerNotes : "",
      }))
      : [{ id: "slide-1", background: "#ffffff", elements: [], speakerNotes: "" }];
    return {
      slides,
      activeSlideId: slides[0].id,
      aspectRatio: typeof initialState?.aspectRatio === "string" ? initialState.aspectRatio : "16:9",
    };
  }
  return {
    blocks: Array.isArray(initialState?.blocks) ? [...initialState.blocks] : [],
  };
}

function resolveCellSheet(wb, { sheetId, sheetName }) {
  const sheet = sheetId !== undefined
    ? wb.sheets.find((s) => s.id === sheetId)
    : sheetName !== undefined
      ? wb.sheets.find((s) => s.name === sheetName)
      : wb.sheets.find((s) => s.id === wb.activeSheetId) || wb.sheets[0];
  if (!sheet) throw makeHostError("Target sheet not found.", "ERR_SHEET_NOT_FOUND");
  return sheet;
}

function applySpreadsheetOp(session, op, clock, actorId) {
  const wb = session.state;
  const findSheet = (sheetId) => wb.sheets.find((s) => s.id === sheetId || s.name === sheetId) || wb.sheets[0];

  switch (op.type) {
    case "sheet.add": {
      const id = typeof op.sheetId === "string" && op.sheetId.trim() ? op.sheetId.trim() : `sheet-${wb.sheets.length + 1}-${crypto.randomBytes(2).toString("hex")}`;
      if (wb.sheets.some((s) => s.id === id)) return { applied: false, reason: "duplicate_sheet" };
      const name = typeof op.name === "string" && op.name.trim() ? op.name.trim().slice(0, 64) : `Sheet${wb.sheets.length + 1}`;
      wb.sheets.push({ id, name, cells: {}, charts: [], objects: [] });
      evaluateWorkbookFormulas(wb);
      return { applied: true, sheetId: id };
    }
    case "sheet.rename": {
      const sheet = findSheet(op.sheetId);
      if (!sheet) throw makeHostError("Target sheet not found.", "ERR_SHEET_NOT_FOUND");
      const name = typeof op.name === "string" ? op.name.trim().slice(0, 64) : "";
      if (!name) throw makeHostError("Sheet name is required.", "ERR_INVALID_OP");
      sheet.name = name;
      evaluateWorkbookFormulas(wb);
      return { applied: true, sheetId: sheet.id };
    }
    case "sheet.delete": {
      if (wb.sheets.length <= 1) throw makeHostError("Workbook must retain at least one sheet.", "ERR_INVALID_OP");
      const idx = wb.sheets.findIndex((s) => s.id === op.sheetId);
      if (idx < 0) return { applied: false, reason: "not_found" };
      wb.sheets.splice(idx, 1);
      if (wb.activeSheetId === op.sheetId) wb.activeSheetId = wb.sheets[0].id;
      evaluateWorkbookFormulas(wb);
      return { applied: true, sheetId: op.sheetId };
    }
    case "sheet.reorder": {
      if (!Array.isArray(op.order)) throw makeHostError("sheet.reorder requires an order array.", "ERR_INVALID_OP");
      const byId = new Map(wb.sheets.map((s) => [s.id, s]));
      const reordered = [];
      for (const id of op.order) {
        const s = byId.get(id);
        if (s) { reordered.push(s); byId.delete(id); }
      }
      for (const remaining of byId.values()) reordered.push(remaining);
      wb.sheets = reordered;
      evaluateWorkbookFormulas(wb);
      return { applied: true };
    }
    case "cell.set": {
      const sheet = resolveCellSheet(wb, op);
      const parsed = parseCellRef(op.cell);
      if (!parsed) throw makeHostError(`Invalid cell reference: ${String(op.cell || "")}`, "ERR_INVALID_OP");
      const existing = sheet.cells[parsed.canonical];
      if (existing && !compareClock(clock, actorId, existing._clock || 0, existing._actor || "")) {
        return { applied: false, reason: "lww_stale" };
      }
      const next = {
        value: op.formula ? null : (op.value ?? null),
        formula: typeof op.formula === "string" && op.formula.trim()
          ? op.formula.trim()
          : (typeof op.value === "string" && op.value.trim().startsWith("=") ? op.value.trim() : null),
        style: op.style && typeof op.style === "object"
          ? { ...(existing?.style || {}), ...op.style }
          : (existing?.style || null),
        computed: null,
        _clock: clock,
        _actor: actorId,
      };
      if (next.formula && next.value === next.formula) next.value = null;
      const exactNumeric = !next.formula ? getExactNumericSourceText(op.numericSourceText, next.value) : null;
      if (exactNumeric !== null) next.numericSourceText = exactNumeric;
      sheet.cells[parsed.canonical] = next;
      evaluateWorkbookFormulas(wb);
      return { applied: true, sheetId: sheet.id, cell: parsed.canonical, computed: sheet.cells[parsed.canonical].computed };
    }
    case "cell.clear": {
      const sheet = resolveCellSheet(wb, op);
      const parsed = parseCellRef(op.cell);
      if (!parsed) throw makeHostError(`Invalid cell reference: ${String(op.cell || "")}`, "ERR_INVALID_OP");
      delete sheet.cells[parsed.canonical];
      evaluateWorkbookFormulas(wb);
      return { applied: true, sheetId: sheet.id, cell: parsed.canonical };
    }
    case "cell.style": {
      const sheet = resolveCellSheet(wb, op);
      const parsed = parseCellRef(op.cell);
      if (!parsed || !op.style || typeof op.style !== "object") {
        throw makeHostError("cell.style requires valid cell and style object.", "ERR_INVALID_OP");
      }
      const existing = sheet.cells[parsed.canonical] || { value: null, formula: null, computed: null, style: null, _clock: clock, _actor: actorId };
      existing.style = { ...(existing.style || {}), ...op.style };
      existing._clock = clock;
      existing._actor = actorId;
      sheet.cells[parsed.canonical] = existing;
      return { applied: true, sheetId: sheet.id, cell: parsed.canonical };
    }
    case "chart.upsert": {
      const sheet = findSheet(op.sheetId);
      if (!sheet || !op.chart || typeof op.chart !== "object") {
        throw makeHostError("chart.upsert requires a chart definition.", "ERR_INVALID_OP");
      }
      const chartType = String(op.chart.type || "").trim().toLowerCase();
      if (!SUPPORTED_CHART_TYPE_SET.has(chartType)) {
        throw makeHostError(`Unsupported chart type '${chartType}'. Supported: ${SUPPORTED_CHART_TYPES.join(", ")}`, "ERR_INVALID_OP");
      }
      const id = typeof op.chart.id === "string" && op.chart.id.trim() ? op.chart.id.trim() : `chart-${crypto.randomBytes(4).toString("hex")}`;
      const record = {
        id,
        type: chartType,
        title: typeof op.chart.title === "string" ? op.chart.title.slice(0, 200) : "",
        dataRange: typeof op.chart.dataRange === "string" ? op.chart.dataRange.trim() : "",
        series: Array.isArray(op.chart.series) ? op.chart.series : [],
        position: op.chart.position && typeof op.chart.position === "object" ? { ...op.chart.position } : { x: 0, y: 0, width: 480, height: 300 },
        options: op.chart.options && typeof op.chart.options === "object" ? { ...op.chart.options } : {},
        _clock: clock,
        _actor: actorId,
      };
      const idx = sheet.charts.findIndex((c) => c.id === id);
      if (sheet.charts[idx]?.sourceAnchor) record.sourceAnchor = sheet.charts[idx].sourceAnchor;
      if (idx >= 0) sheet.charts[idx] = record;
      else sheet.charts.push(record);
      return { applied: true, sheetId: sheet.id, chartId: id };
    }
    case "chart.delete": {
      const sheet = findSheet(op.sheetId);
      if (!sheet) return { applied: false };
      const before = sheet.charts.length;
      sheet.charts = sheet.charts.filter((c) => c.id !== op.chartId);
      return { applied: sheet.charts.length !== before };
    }
    case "object.upsert": {
      const sheet = findSheet(op.sheetId);
      if (!sheet || !op.object || typeof op.object !== "object") {
        throw makeHostError("object.upsert requires an object payload.", "ERR_INVALID_OP");
      }
      const kind = String(op.object.kind || "").trim().toLowerCase();
      if (!SUPPORTED_OBJECT_KINDS.has(kind)) {
        throw makeHostError(`Unsupported spreadsheet object kind: ${kind}`, "ERR_INVALID_OP");
      }
      const id = typeof op.object.id === "string" && op.object.id.trim() ? op.object.id.trim() : `obj-${crypto.randomBytes(4).toString("hex")}`;
      const record = {
        id,
        kind,
        ...(kind === "image" ? { src: typeof op.object.src === "string" ? op.object.src : "", alt: typeof op.object.alt === "string" ? op.object.alt : "" } : {}),
        ...(kind === "textbox" ? { text: typeof op.object.text === "string" ? op.object.text : "" } : {}),
        ...(kind === "checkbox" ? { label: typeof op.object.label === "string" ? op.object.label : "", checked: Boolean(op.object.checked), linkedCell: typeof op.object.linkedCell === "string" ? op.object.linkedCell : null } : {}),
        position: op.object.position && typeof op.object.position === "object" ? { ...op.object.position } : { x: 0, y: 0, width: 160, height: 48 },
        _clock: clock,
        _actor: actorId,
      };
      const idx = sheet.objects.findIndex((o) => o.id === id);
      if (sheet.objects[idx]?.sourceAnchor) record.sourceAnchor = sheet.objects[idx].sourceAnchor;
      if (idx >= 0) sheet.objects[idx] = record;
      else sheet.objects.push(record);
      return { applied: true, sheetId: sheet.id, objectId: id };
    }
    case "object.delete": {
      const sheet = findSheet(op.sheetId);
      if (!sheet) return { applied: false };
      const before = sheet.objects.length;
      sheet.objects = sheet.objects.filter((o) => o.id !== op.objectId);
      return { applied: sheet.objects.length !== before };
    }
    default:
      throw makeHostError(`Unsupported spreadsheet op: ${String(op.type || "")}`, "ERR_INVALID_OP");
  }
}

function applyPresentationOp(session, op, clock, actorId) {
  const deck = session.state;
  const findSlide = (slideId) => deck.slides.find((s) => s.id === slideId) || deck.slides[0];

  switch (op.type) {
    case "slide.add": {
      const id = typeof op.slideId === "string" && op.slideId.trim() ? op.slideId.trim() : `slide-${deck.slides.length + 1}-${crypto.randomBytes(2).toString("hex")}`;
      if (deck.slides.some((s) => s.id === id)) return { applied: false, reason: "duplicate_slide" };
      const slide = {
        id,
        background: sanitizeCssBackground(op.background),
        elements: [],
        speakerNotes: typeof op.speakerNotes === "string" ? op.speakerNotes : "",
      };
      const insertAt = Number.isInteger(op.index) && op.index >= 0 && op.index <= deck.slides.length
        ? op.index
        : deck.slides.length;
      deck.slides.splice(insertAt, 0, slide);
      return { applied: true, slideId: id, index: insertAt };
    }
    case "slide.delete": {
      if (deck.slides.length <= 1) throw makeHostError("Presentation must retain at least one slide.", "ERR_INVALID_OP");
      const idx = deck.slides.findIndex((s) => s.id === op.slideId);
      if (idx < 0) return { applied: false, reason: "not_found" };
      deck.slides.splice(idx, 1);
      if (deck.activeSlideId === op.slideId) deck.activeSlideId = deck.slides[0].id;
      return { applied: true, slideId: op.slideId };
    }
    case "slide.reorder": {
      if (!Array.isArray(op.order)) throw makeHostError("slide.reorder requires an order array.", "ERR_INVALID_OP");
      const byId = new Map(deck.slides.map((s) => [s.id, s]));
      const nextSlides = [];
      for (const id of op.order) {
        const s = byId.get(id);
        if (s) { nextSlides.push(s); byId.delete(id); }
      }
      for (const rem of byId.values()) nextSlides.push(rem);
      deck.slides = nextSlides;
      return { applied: true };
    }
    case "slide.setSpeakerNotes": {
      const slide = findSlide(op.slideId);
      if (!slide) throw makeHostError("Target slide not found.", "ERR_SLIDE_NOT_FOUND");
      if (!compareClock(clock, actorId, slide._notesClock || 0, slide._notesActor || "")) {
        return { applied: false, reason: "lww_stale" };
      }
      slide.speakerNotes = typeof op.speakerNotes === "string" ? op.speakerNotes : "";
      slide._notesClock = clock;
      slide._notesActor = actorId;
      return { applied: true, slideId: slide.id };
    }
    case "slide.updateBackground": {
      const slide = findSlide(op.slideId);
      if (!slide) throw makeHostError("Target slide not found.", "ERR_SLIDE_NOT_FOUND");
      slide.background = sanitizeCssBackground(op.background);
      return { applied: true, slideId: slide.id };
    }
    case "element.upsert": {
      const slide = findSlide(op.slideId);
      if (!slide || !op.element || typeof op.element !== "object") {
        throw makeHostError("element.upsert requires slideId and element payload.", "ERR_INVALID_OP");
      }
      const kind = String(op.element.kind || "").trim().toLowerCase();
      if (!SUPPORTED_SLIDE_ELEMENT_KINDS.has(kind)) {
        throw makeHostError(`Unsupported slide element kind: ${kind}`, "ERR_INVALID_OP");
      }
      if (kind === "chart" && op.element.chartType && !SUPPORTED_CHART_TYPE_SET.has(String(op.element.chartType).toLowerCase())) {
        throw makeHostError(`Unsupported chart type: ${op.element.chartType}`, "ERR_INVALID_OP");
      }
      const id = typeof op.element.id === "string" && op.element.id.trim() ? op.element.id.trim() : `el-${crypto.randomBytes(4).toString("hex")}`;
      const existingIdx = slide.elements.findIndex((e) => e.id === id);
      const existing = existingIdx >= 0 ? slide.elements[existingIdx] : null;
      if (existing && !compareClock(clock, actorId, existing._clock || 0, existing._actor || "")) {
        return { applied: false, reason: "lww_stale" };
      }
      const crop = op.element.crop !== undefined ? normalizeCrop(op.element.crop) : (existing?.crop ?? null);
      const border = op.element.border !== undefined ? normalizeBorder(op.element.border) : (existing?.border ?? null);
      const nextEl = {
        ...(existing || {}),
        ...op.element,
        id,
        kind,
        x: Number.isFinite(Number(op.element.x)) ? Number(op.element.x) : (existing?.x ?? 0),
        y: Number.isFinite(Number(op.element.y)) ? Number(op.element.y) : (existing?.y ?? 0),
        width: Number.isFinite(Number(op.element.width)) ? Number(op.element.width) : (existing?.width ?? 320),
        height: Number.isFinite(Number(op.element.height)) ? Number(op.element.height) : (existing?.height ?? 180),
        ...(crop ? { crop } : {}),
        ...(border ? { border } : {}),
        _clock: clock,
        _actor: actorId,
      };
      if (existingIdx >= 0) slide.elements[existingIdx] = nextEl;
      else slide.elements.push(nextEl);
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
      throw makeHostError(`Unsupported presentation op: ${String(op.type || "")}`, "ERR_INVALID_OP");
  }
}

function applySharedAnnotationOp(session, op, clock, actorId) {
  if (op.type === "annotation.add") {
    const id = typeof op.id === "string" && op.id.trim() ? op.id.trim() : `ann-${crypto.randomBytes(4).toString("hex")}`;
    const annotation = {
      id,
      target: typeof op.target === "string" ? op.target : "",
      comment: typeof op.comment === "string" ? op.comment : "",
      author: typeof op.author === "string" ? op.author : actorId,
      resolved: false,
      createdAt: Date.now(),
      _clock: clock,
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

// ---------------------------------------------------------------------------
// OpenXML (.xlsx / .pptx) & HTML / JSON Export Snapshots (High-Fidelity OOXML)
// ---------------------------------------------------------------------------

const NAMED_CSS_HEX_COLORS = Object.freeze({
  black: "000000",
  white: "FFFFFF",
  red: "FF0000",
  green: "008000",
  lime: "00FF00",
  blue: "0000FF",
  yellow: "FFFF00",
  orange: "FFA500",
  purple: "800080",
  pink: "FFC0CB",
  gray: "808080",
  grey: "808080",
  silver: "C0C0C0",
  navy: "000080",
  teal: "008080",
  cyan: "00FFFF",
  aqua: "00FFFF",
  magenta: "FF00FF",
  maroon: "800000",
  olive: "808000",
  gold: "FFD700",
  indigo: "4B0082",
  violet: "EE82EE",
  coral: "FF7F50",
  slate: "708090",
});

const DEFAULT_CHART_PALETTE = ["4472C4", "ED7D31", "A5A5A5", "FFC000", "5B9BD5", "70AD47", "264478", "9E480E"];
const EMU_PER_PX = 9525;

function pxToEmu(px, fallback = 0) {
  const num = Number(px);
  if (!Number.isFinite(num)) return Math.round(fallback * EMU_PER_PX);
  return Math.max(0, Math.round(num * EMU_PER_PX));
}

function normalizeHexRgb(raw) {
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
  const named = NAMED_CSS_HEX_COLORS[trimmed.toLowerCase()];
  return named || null;
}

function normalizeArgb(raw) {
  const rgb = normalizeHexRgb(raw);
  return rgb ? `FF${rgb}` : null;
}

function decodeImageDataUrl(rawSrc) {
  if (typeof rawSrc !== "string") return null;
  const trimmed = rawSrc.trim();
  const match = trimmed.match(/^data:image\/([a-zA-Z0-9.+-]+);base64,([\s\S]+)$/);
  if (!match) return null;
  const subtype = match[1].toLowerCase();
  let ext = "png";
  let contentType = "image/png";
  if (subtype === "jpeg" || subtype === "jpg") { ext = "jpeg"; contentType = "image/jpeg"; }
  else if (subtype === "gif") { ext = "gif"; contentType = "image/gif"; }
  else if (subtype === "webp") { ext = "webp"; contentType = "image/webp"; }
  else if (subtype === "bmp") { ext = "bmp"; contentType = "image/bmp"; }
  else if (subtype === "svg+xml" || subtype === "svg") { ext = "svg"; contentType = "image/svg+xml"; }
  else if (subtype === "png") { ext = "png"; contentType = "image/png"; }
  const b64 = match[2].replace(/\s+/g, "");
  const bytes = Buffer.from(b64, "base64");
  if (bytes.length === 0) return null;
  return { ext, contentType, bytes };
}

function isSafeHttpImageUrl(rawSrc) {
  if (typeof rawSrc !== "string") return false;
  try {
    const parsed = new URL(rawSrc.trim());
    return parsed.protocol === "https:" || parsed.protocol === "http:";
  } catch {
    return false;
  }
}

function normalizeOoxmlChartSeries(chart) {
  const rawSeries = Array.isArray(chart?.series) ? chart.series : [];
  if (rawSeries.length === 0) {
    return { categories: ["Item 1"], seriesList: [{ name: chart?.title || "Series 1", values: [0], color: DEFAULT_CHART_PALETTE[0] }] };
  }
  // Format 1: multi-series [{ name, values: [...], categories?: [...], color }]
  if (rawSeries.some((s) => Array.isArray(s?.values))) {
    const maxLen = Math.max(1, ...rawSeries.map((s) => (Array.isArray(s?.values) ? s.values.length : 0)));
    const firstWithCats = rawSeries.find((s) => Array.isArray(s?.categories) && s.categories.length > 0);
    const categories = firstWithCats
      ? Array.from({ length: maxLen }, (_, idx) => String(firstWithCats.categories[idx] ?? `Item ${idx + 1}`))
      : Array.from({ length: maxLen }, (_, idx) => `Item ${idx + 1}`);
    const seriesList = rawSeries.map((s, idx) => ({
      name: String(s?.name || s?.label || `Series ${idx + 1}`),
      values: Array.from({ length: maxLen }, (_, i) => {
        const v = Number(Array.isArray(s?.values) ? s.values[i] : 0);
        return Number.isFinite(v) ? v : 0;
      }),
      color: normalizeHexRgb(s?.color) || DEFAULT_CHART_PALETTE[idx % DEFAULT_CHART_PALETTE.length],
    }));
    return { categories, seriesList };
  }
  // Format 2: scatter points [{ x, y, label }]
  if (String(chart?.type || chart?.chartType || "").toLowerCase() === "scatter" && rawSeries.some((s) => s && s.x !== undefined && s.y !== undefined)) {
    return {
      isScatterXY: true,
      categories: rawSeries.map((s, i) => String(s?.label ?? s?.x ?? i + 1)),
      seriesList: [{
        name: String(chart?.title || "Series 1"),
        xValues: rawSeries.map((s, i) => (Number.isFinite(Number(s?.x)) ? Number(s.x) : i + 1)),
        values: rawSeries.map((s) => (Number.isFinite(Number(s?.y ?? s?.value)) ? Number(s.y ?? s.value) : 0)),
        color: normalizeHexRgb(rawSeries[0]?.color) || DEFAULT_CHART_PALETTE[0],
      }],
    };
  }
  // Format 3: labeled point array [{ label, value, color }]
  const categories = rawSeries.map((pt, idx) => String(pt?.label || pt?.name || `Item ${idx + 1}`));
  const values = rawSeries.map((pt) => {
    const n = Number(pt?.value ?? pt?.y ?? 0);
    return Number.isFinite(n) ? n : 0;
  });
  const pointColors = rawSeries.map((pt, idx) => normalizeHexRgb(pt?.color) || DEFAULT_CHART_PALETTE[idx % DEFAULT_CHART_PALETTE.length]);
  return {
    categories,
    seriesList: [{
      name: String(chart?.title || "Series 1"),
      values,
      color: pointColors[0] || DEFAULT_CHART_PALETTE[0],
      pointColors,
    }],
  };
}

function buildChartPartXml(chart) {
  const chartType = String(chart?.type || chart?.chartType || "bar").trim().toLowerCase();
  const titleText = typeof chart?.title === "string" && chart.title.trim() ? chart.title : "";
  const normalized = normalizeOoxmlChartSeries(chart);
  const { categories, seriesList, isScatterXY } = normalized;

  const strLitXml = `<c:strLit><c:ptCount val="${categories.length}"/>${categories.map((cat, i) => `<c:pt idx="${i}"><c:v>${escapeXml(cat)}</c:v></c:pt>`).join("")}</c:strLit>`;

  const buildStandardSerXml = (ser, sIdx) => {
    const numLitXml = `<c:numLit><c:formatCode>General</c:formatCode><c:ptCount val="${ser.values.length}"/>${ser.values.map((v, i) => `<c:pt idx="${i}"><c:v>${v}</c:v></c:pt>`).join("")}</c:numLit>`;
    const dPtXml = Array.isArray(ser.pointColors) && ser.pointColors.length > 1
      ? ser.pointColors.map((rgb, i) => `<c:dPt><c:idx val="${i}"/><c:spPr><a:solidFill><a:srgbClr val="${rgb}"/></a:solidFill></c:spPr></c:dPt>`).join("")
      : "";
    const spPrXml = chartType === "line"
      ? `<c:spPr><a:ln w="25400"><a:solidFill><a:srgbClr val="${ser.color}"/></a:solidFill></a:ln></c:spPr>`
      : `<c:spPr><a:solidFill><a:srgbClr val="${ser.color}"/></a:solidFill></c:spPr>`;
    return `<c:ser><c:idx val="${sIdx}"/><c:order val="${sIdx}"/><c:tx><c:v>${escapeXml(ser.name)}</c:v></c:tx>${spPrXml}${dPtXml}<c:cat>${strLitXml}</c:cat><c:val>${numLitXml}</c:val></c:ser>`;
  };

  let plotChartsXml = "";
  let axesXml = "";
  const catAxId = 1001;
  const valAxId = 1002;

  if (chartType === "pie") {
    const serXml = seriesList.slice(0, 1).map((ser, sIdx) => buildStandardSerXml(ser, sIdx)).join("");
    plotChartsXml = `<c:pieChart><c:varyColors val="1"/>${serXml}</c:pieChart>`;
  } else if (chartType === "scatter") {
    const serXml = seriesList.map((ser, sIdx) => {
      const xs = isScatterXY ? ser.xValues : ser.values.map((_, i) => i + 1);
      const xXml = `<c:xVal><c:numLit><c:formatCode>General</c:formatCode><c:ptCount val="${xs.length}"/>${xs.map((v, i) => `<c:pt idx="${i}"><c:v>${v}</c:v></c:pt>`).join("")}</c:numLit></c:xVal>`;
      const yXml = `<c:yVal><c:numLit><c:formatCode>General</c:formatCode><c:ptCount val="${ser.values.length}"/>${ser.values.map((v, i) => `<c:pt idx="${i}"><c:v>${v}</c:v></c:pt>`).join("")}</c:numLit></c:yVal>`;
      return `<c:ser><c:idx val="${sIdx}"/><c:order val="${sIdx}"/><c:tx><c:v>${escapeXml(ser.name)}</c:v></c:tx><c:spPr><a:ln w="19050"><a:solidFill><a:srgbClr val="${ser.color}"/></a:solidFill></a:ln></c:spPr>${xXml}${yXml}</c:ser>`;
    }).join("");
    plotChartsXml = `<c:scatterChart><c:scatterStyle val="lineMarker"/><c:varyColors val="0"/>${serXml}<c:axId val="${catAxId}"/><c:axId val="${valAxId}"/></c:scatterChart>`;
    axesXml = `<c:valAx><c:axId val="${catAxId}"/><c:scaling><c:orientation val="minMax"/></c:scaling><c:delete val="0"/><c:axPos val="b"/><c:crossAx val="${valAxId}"/></c:valAx><c:valAx><c:axId val="${valAxId}"/><c:scaling><c:orientation val="minMax"/></c:scaling><c:delete val="0"/><c:axPos val="l"/><c:majorGridlines/><c:crossAx val="${catAxId}"/></c:valAx>`;
  } else if (chartType === "line") {
    const serXml = seriesList.map((ser, sIdx) => buildStandardSerXml(ser, sIdx)).join("");
    plotChartsXml = `<c:lineChart><c:grouping val="standard"/><c:varyColors val="0"/>${serXml}<c:axId val="${catAxId}"/><c:axId val="${valAxId}"/></c:lineChart>`;
    axesXml = `<c:catAx><c:axId val="${catAxId}"/><c:scaling><c:orientation val="minMax"/></c:scaling><c:delete val="0"/><c:axPos val="b"/><c:crossAx val="${valAxId}"/></c:catAx><c:valAx><c:axId val="${valAxId}"/><c:scaling><c:orientation val="minMax"/></c:scaling><c:delete val="0"/><c:axPos val="l"/><c:majorGridlines/><c:crossAx val="${catAxId}"/></c:valAx>`;
  } else if (chartType === "area") {
    const serXml = seriesList.map((ser, sIdx) => buildStandardSerXml(ser, sIdx)).join("");
    plotChartsXml = `<c:areaChart><c:grouping val="standard"/><c:varyColors val="0"/>${serXml}<c:axId val="${catAxId}"/><c:axId val="${valAxId}"/></c:areaChart>`;
    axesXml = `<c:catAx><c:axId val="${catAxId}"/><c:scaling><c:orientation val="minMax"/></c:scaling><c:delete val="0"/><c:axPos val="b"/><c:crossAx val="${valAxId}"/></c:catAx><c:valAx><c:axId val="${valAxId}"/><c:scaling><c:orientation val="minMax"/></c:scaling><c:delete val="0"/><c:axPos val="l"/><c:majorGridlines/><c:crossAx val="${catAxId}"/></c:valAx>`;
  } else if (chartType === "combo" && seriesList.length >= 2) {
    const barSer = buildStandardSerXml(seriesList[0], 0);
    const lineSer = seriesList.slice(1).map((ser, idx) => buildStandardSerXml(ser, idx + 1)).join("");
    plotChartsXml = `<c:barChart><c:barDir val="col"/><c:grouping val="clustered"/><c:varyColors val="0"/>${barSer}<c:axId val="${catAxId}"/><c:axId val="${valAxId}"/></c:barChart><c:lineChart><c:grouping val="standard"/><c:varyColors val="0"/>${lineSer}<c:axId val="${catAxId}"/><c:axId val="${valAxId}"/></c:lineChart>`;
    axesXml = `<c:catAx><c:axId val="${catAxId}"/><c:scaling><c:orientation val="minMax"/></c:scaling><c:delete val="0"/><c:axPos val="b"/><c:crossAx val="${valAxId}"/></c:catAx><c:valAx><c:axId val="${valAxId}"/><c:scaling><c:orientation val="minMax"/></c:scaling><c:delete val="0"/><c:axPos val="l"/><c:majorGridlines/><c:crossAx val="${catAxId}"/></c:valAx>`;
  } else {
    const barDir = chartType === "funnel" ? "bar" : "col";
    const gapWidthXml = chartType === "histogram" ? `<c:gapWidth val="0"/>` : "";
    const serXml = seriesList.map((ser, sIdx) => buildStandardSerXml(ser, sIdx)).join("");
    plotChartsXml = `<c:barChart><c:barDir val="${barDir}"/><c:grouping val="clustered"/><c:varyColors val="0"/>${serXml}${gapWidthXml}<c:axId val="${catAxId}"/><c:axId val="${valAxId}"/></c:barChart>`;
    axesXml = `<c:catAx><c:axId val="${catAxId}"/><c:scaling><c:orientation val="minMax"/></c:scaling><c:delete val="0"/><c:axPos val="b"/><c:crossAx val="${valAxId}"/></c:catAx><c:valAx><c:axId val="${valAxId}"/><c:scaling><c:orientation val="minMax"/></c:scaling><c:delete val="0"/><c:axPos val="l"/><c:majorGridlines/><c:crossAx val="${catAxId}"/></c:valAx>`;
  }

  const titleXml = titleText
    ? `<c:title><c:tx><c:rich><a:bodyPr/><a:lstStyle/><a:p><a:pPr><a:defRPr b="1" sz="1400"/></a:pPr><a:r><a:rPr lang="en-US" b="1" sz="1400"/>${openATag(titleText)}${escapeXml(titleText)}</a:t></a:r></a:p></c:rich></c:tx><c:overlay val="0"/></c:title>`
    : `<c:autoTitleDeleted val="1"/>`;

  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<c:chartSpace xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <c:lang val="en-US"/>
  <c:roundedCorners val="0"/>
  <c:chart>
    ${titleXml}
    <c:plotArea>
      <c:layout/>
      ${plotChartsXml}
      ${axesXml}
    </c:plotArea>
    <c:legend><c:legendPos val="b"/><c:overlay val="0"/></c:legend>
    <c:plotVisOnly val="1"/>
  </c:chart>
</c:chartSpace>`;
}

function createXlsxStyleRegistry() {
  const numFmts = [];
  const numFmtIndex = new Map();
  let nextNumFmtId = 164;

  const fonts = [`<font><sz val="11"/><name val="Calibri"/></font>`];
  const fontIndex = new Map([["__default__", 0]]);

  // SpreadsheetML mandates fills[0]=none and fills[1]=gray125.
  const fills = [
    `<fill><patternFill patternType="none"/></fill>`,
    `<fill><patternFill patternType="gray125"/></fill>`,
  ];
  const fillIndex = new Map([["__none__", 0], ["__gray125__", 1]]);

  const borders = [`<border><left/><right/><top/><bottom/><diagonal/></border>`];
  const borderIndex = new Map([["__none__", 0]]);

  const cellXfs = [`<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>`];
  const xfIndex = new Map([["__default__", 0]]);

  const resolveNumberFormatId = (rawFormat) => {
    if (typeof rawFormat !== "string" || !rawFormat.trim()) return 0;
    const trimmed = rawFormat.trim();
    const lower = trimmed.toLowerCase();
    let code = trimmed;
    if (lower === "currency") code = "$#,##0.00";
    else if (lower === "percent" || lower === "percentage") code = "0.0%";
    else if (lower === "integer") code = "#,##0";
    else if (lower === "decimal" || lower === "number") code = "#,##0.00";
    else if (lower === "date") code = "yyyy-mm-dd";
    else if (lower === "general") return 0;
    if (numFmtIndex.has(code)) return numFmtIndex.get(code);
    const id = nextNumFmtId++;
    numFmtIndex.set(code, id);
    numFmts.push(`<numFmt numFmtId="${id}" formatCode="${escapeXml(code)}"/>`);
    return id;
  };

  const resolveFontId = (style) => {
    const bold = Boolean(style.bold || style.fontWeight === "bold" || Number(style.fontWeight) >= 600);
    const italic = Boolean(style.italic || style.fontStyle === "italic");
    const underline = Boolean(style.underline || style.textDecoration === "underline");
    const strike = Boolean(style.strike || style.strikethrough || style.textDecoration === "line-through");
    const fontSize = Number.isFinite(Number(style.fontSize)) && Number(style.fontSize) > 0
      ? Math.min(200, Math.max(6, Number(style.fontSize)))
      : 11;
    const fontFamily = typeof style.fontFamily === "string" && style.fontFamily.trim()
      ? style.fontFamily.trim().slice(0, 64)
      : "Calibri";
    const colorArgb = normalizeArgb(style.color || style.textColor || style.fontColor);
    if (!bold && !italic && !underline && !strike && fontSize === 11 && fontFamily === "Calibri" && !colorArgb) {
      return 0;
    }
    const key = JSON.stringify([bold, italic, underline, strike, fontSize, fontFamily, colorArgb]);
    if (fontIndex.has(key)) return fontIndex.get(key);
    const parts = [];
    if (bold) parts.push("<b/>");
    if (italic) parts.push("<i/>");
    if (underline) parts.push("<u/>");
    if (strike) parts.push("<strike/>");
    parts.push(`<sz val="${fontSize}"/>`);
    if (colorArgb) parts.push(`<color rgb="${colorArgb}"/>`);
    parts.push(`<name val="${escapeXml(fontFamily)}"/>`);
    const id = fonts.length;
    fonts.push(`<font>${parts.join("")}</font>`);
    fontIndex.set(key, id);
    return id;
  };

  const resolveFillId = (style) => {
    const bgRaw = style.backgroundColor ?? style.background ?? style.fill ?? style.bgColor;
    const argb = normalizeArgb(bgRaw);
    if (!argb) return 0;
    if (fillIndex.has(argb)) return fillIndex.get(argb);
    const id = fills.length;
    fills.push(`<fill><patternFill patternType="solid"><fgColor rgb="${argb}"/><bgColor indexed="64"/></patternFill></fill>`);
    fillIndex.set(argb, id);
    return id;
  };

  const mapSpreadsheetBorderStyle = (rawStyle) => {
    const s = String(rawStyle || "thin").trim().toLowerCase();
    if (s === "none") return "";
    if (s === "dashed") return "dashed";
    if (s === "dotted") return "dotted";
    if (s === "double") return "double";
    if (s === "medium") return "medium";
    if (s === "thick") return "thick";
    return "thin";
  };

  const resolveBorderId = (style) => {
    const raw = style.border;
    if (!raw) return 0;
    const sides = { left: null, right: null, top: null, bottom: null };
    if (typeof raw === "string") {
      const trimmed = raw.trim();
      if (!trimmed || trimmed.toLowerCase() === "none") return 0;
      const colorToken = trimmed.split(/\s+/).find((tok) => normalizeArgb(tok) !== null);
      const styleToken = trimmed.split(/\s+/).find((tok) => ["thin", "medium", "thick", "solid", "dashed", "dotted", "double"].includes(tok.toLowerCase()));
      const bStyle = mapSpreadsheetBorderStyle(styleToken || "thin");
      const bColor = normalizeArgb(colorToken || "#000000");
      for (const side of Object.keys(sides)) sides[side] = { style: bStyle, color: bColor };
    } else if (typeof raw === "object") {
      const hasExplicitSides = ["left", "right", "top", "bottom"].some((s) => raw[s] !== undefined);
      if (hasExplicitSides) {
        for (const side of Object.keys(sides)) {
          const val = raw[side];
          if (!val || val === "none") continue;
          if (typeof val === "object") {
            const bStyle = mapSpreadsheetBorderStyle(val.style || "thin");
            if (bStyle) sides[side] = { style: bStyle, color: normalizeArgb(val.color || "#000000") };
          } else {
            const bStyle = mapSpreadsheetBorderStyle(typeof val === "string" ? val : "thin");
            if (bStyle) sides[side] = { style: bStyle, color: normalizeArgb(raw.color || "#000000") };
          }
        }
      } else {
        const bStyle = mapSpreadsheetBorderStyle(raw.style || "thin");
        if (bStyle) {
          const bColor = normalizeArgb(raw.color || "#000000");
          for (const side of Object.keys(sides)) sides[side] = { style: bStyle, color: bColor };
        }
      }
    }
    if (!sides.left && !sides.right && !sides.top && !sides.bottom) return 0;
    const key = JSON.stringify(sides);
    if (borderIndex.has(key)) return borderIndex.get(key);
    const renderSide = (name, spec) => (spec
      ? `<${name} style="${spec.style}"><color rgb="${spec.color}"/></${name}>`
      : `<${name}/>`);
    const id = borders.length;
    borders.push(`<border>${renderSide("left", sides.left)}${renderSide("right", sides.right)}${renderSide("top", sides.top)}${renderSide("bottom", sides.bottom)}<diagonal/></border>`);
    borderIndex.set(key, id);
    return id;
  };

  const registerCellStyle = (style) => {
    if (!style || typeof style !== "object") return 0;
    const numFmtId = resolveNumberFormatId(style.numberFormat);
    const fontId = resolveFontId(style);
    const fillId = resolveFillId(style);
    const borderId = resolveBorderId(style);
    const alignRaw = String(style.align || style.textAlign || style.horizontalAlign || "").trim().toLowerCase();
    const horizontal = ["left", "center", "right", "justify"].includes(alignRaw) ? alignRaw : "";
    const vAlignRaw = String(style.verticalAlign || "").trim().toLowerCase();
    const vertical = ["top", "center", "bottom"].includes(vAlignRaw) ? vAlignRaw : "";
    const wrapText = Boolean(style.wrapText || style.wrap);
    const hasAlignment = Boolean(horizontal || vertical || wrapText);
    if (numFmtId === 0 && fontId === 0 && fillId === 0 && borderId === 0 && !hasAlignment) {
      return 0;
    }
    const key = JSON.stringify([numFmtId, fontId, fillId, borderId, horizontal, vertical, wrapText]);
    if (xfIndex.has(key)) return xfIndex.get(key);
    const attrs = [
      `numFmtId="${numFmtId}"`,
      `fontId="${fontId}"`,
      `fillId="${fillId}"`,
      `borderId="${borderId}"`,
      `xfId="0"`,
    ];
    if (numFmtId > 0) attrs.push(`applyNumberFormat="1"`);
    if (fontId > 0) attrs.push(`applyFont="1"`);
    if (fillId > 0) attrs.push(`applyFill="1"`);
    if (borderId > 0) attrs.push(`applyBorder="1"`);
    if (hasAlignment) attrs.push(`applyAlignment="1"`);
    let body = "";
    if (hasAlignment) {
      const aAttrs = [];
      if (horizontal) aAttrs.push(`horizontal="${horizontal}"`);
      if (vertical) aAttrs.push(`vertical="${vertical}"`);
      if (wrapText) aAttrs.push(`wrapText="1"`);
      body = `<alignment ${aAttrs.join(" ")}/>`;
    }
    const id = cellXfs.length;
    cellXfs.push(body ? `<xf ${attrs.join(" ")}>${body}</xf>` : `<xf ${attrs.join(" ")}/>`);
    xfIndex.set(key, id);
    return id;
  };

  const toXml = () => {
    const numFmtsXml = numFmts.length > 0 ? `<numFmts count="${numFmts.length}">${numFmts.join("")}</numFmts>` : "";
    return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">${numFmtsXml}<fonts count="${fonts.length}">${fonts.join("")}</fonts><fills count="${fills.length}">${fills.join("")}</fills><borders count="${borders.length}">${borders.join("")}</borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs><cellXfs count="${cellXfs.length}">${cellXfs.join("")}</cellXfs></styleSheet>`;
  };

  return { registerCellStyle, toXml };
}

// XLSX row heights are points. Drawing markers use zero-based rows and EMU offsets.
function drawingRows(heights) {
  let delta = 0;
  const changes = Object.entries(heights).map(([row, ht]) => [Number(row), Number(ht)])
    .filter(([row, ht]) => Number.isInteger(row) && row > 0 && Number.isFinite(ht) && ht > 0)
    .sort(([a], [b]) => a - b)
    .map(([row, ht]) => {
      delta += ht * 96 / 72 - 20;
      return { row, delta, bottom: row * 20 + delta };
    });
  function preceding(value, key) {
    let lo = 0, hi = changes.length;
    while (lo < hi) {
      const mid = Math.floor((lo + hi) / 2);
      if (changes[mid][key] <= value) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }
  const top = row => row * 20 + (changes[preceding(row, "row") - 1]?.delta ?? 0);
  return {
    top,
    at(y) {
      const i = preceding(y, "bottom");
      const row = Math.min(i < changes.length ? changes[i].row - 1 : Infinity,
        Math.floor((y - (changes[i - 1]?.delta ?? 0)) / 20));
      return { row, rowOff: pxToEmu(y - top(row)) };
    },
  };
}

function drawingAnchorXml(item, rows, defaultWidth, defaultHeight) {
  const marker = (name, m) => `<xdr:${name}><xdr:col>${Number(m.col)}</xdr:col><xdr:colOff>${Number(m.colOff ?? 0)}</xdr:colOff><xdr:row>${Number(m.row)}</xdr:row><xdr:rowOff>${Number(m.rowOff ?? 0)}</xdr:rowOff></xdr:${name}>`;
  const { sourceAnchor } = item;
  const position = item.position ?? {};
  // Column widths depend on workbook font metrics. Keep native markers for unchanged drawings.
  if (sourceAnchor && ["x", "y", "width", "height"].every(k => position[k] === sourceAnchor.position?.[k])) {
    const { kind, from, to, editAs } = sourceAnchor;
    const ext = `<xdr:ext cx="${pxToEmu(position.width)}" cy="${pxToEmu(position.height)}"/>`;
    if (kind === "absoluteAnchor") return { kind, start: `<xdr:absoluteAnchor><xdr:pos x="${Math.round(position.x * EMU_PER_PX)}" y="${Math.round(position.y * EMU_PER_PX)}"/>${ext}` };
    if (kind === "oneCellAnchor" && from) return { kind, start: `<xdr:oneCellAnchor>${marker("from", from)}${ext}` };
    if (kind === "twoCellAnchor" && from && to) {
      const attr = ["oneCell", "twoCell", "absolute"].includes(editAs) ? ` editAs="${editAs}"` : "";
      return { kind, start: `<xdr:twoCellAnchor${attr}>${marker("from", from)}${marker("to", to)}` };
    }
  }
  const point = (x, y) => ({ col: Math.floor(x / 64), colOff: pxToEmu(x % 64), ...rows.at(y) });
  const x = Math.max(0, Number(position.x) || 0);
  const y = Math.max(0, Number(position.y) || 0);
  const end = point(x + Math.max(0, Number(position.width) || defaultWidth), y + Math.max(0, Number(position.height) || defaultHeight));
  return { kind: "twoCellAnchor", start: `<xdr:twoCellAnchor>${marker("from", point(x, y))}${marker("to", end)}` };
}

function readDrawingAnchor(anchor, kind, rows) {
  const sourceAnchor = { kind, editAs: parseXmlAttrs(anchor.slice(0, anchor.indexOf(">"))).editAs };
  const invalid = () => makeHostError("Invalid spreadsheet drawing anchor.", "ERR_IMPORT_FAILED");
  const marker = (name, xml) => {
    if (!xml) throw invalid();
    const values = {};
    for (const [, key, value] of xml.matchAll(/<xdr:(col|row|colOff|rowOff)>\s*(-?\d+)\s*<\/xdr:\1>/g)) {
      values[key] = Number(value);
    }
    sourceAnchor[name] = values;
    return {
      x: values.col * 64 + (values.colOff ?? 0) / EMU_PER_PX,
      y: rows.top(values.row) + (values.rowOff ?? 0) / EMU_PER_PX,
    };
  };
  const pos = parseXmlAttrs(anchor.match(/<xdr:pos\b([^>]*)>/)?.[1] ?? "");
  const { x, y } = kind === "absoluteAnchor"
    ? { x: Number(pos.x) / EMU_PER_PX, y: Number(pos.y) / EMU_PER_PX }
    : marker("from", anchor.match(/<xdr:from\b[^>]*>([\s\S]*?)<\/xdr:from>/)?.[1]);
  let width, height;
  if (kind === "twoCellAnchor") {
    const end = marker("to", anchor.match(/<xdr:to\b[^>]*>([\s\S]*?)<\/xdr:to>/)?.[1]);
    width = end.x - x;
    height = end.y - y;
  } else {
    const ext = parseXmlAttrs(anchor.match(/<xdr:ext\b([^>]*)>/)?.[1] ?? "");
    width = Number(ext.cx) / EMU_PER_PX;
    height = Number(ext.cy) / EMU_PER_PX;
  }
  if (![x, y, width, height].every(Number.isFinite)) throw invalid();
  sourceAnchor.position = { x, y, width, height };
  return sourceAnchor;
}

function buildXlsxExportBuffer(session) {
  const wb = session.state;
  evaluateWorkbookFormulas(wb);
  const styleRegistry = createXlsxStyleRegistry();
  const extraEntries = [];
  const wbSheetsXml = [];
  const wbRelsXml = [];
  const contentTypeOverrides = [];
  const defaultExtensions = new Map([
    ["rels", "application/vnd.openxmlformats-package.relationships+xml"],
    ["xml", "application/xml"],
  ]);

  let nextDrawingNum = 1;
  let nextChartNum = 1;
  let nextMediaNum = 1;

  wb.sheets.forEach((sheet, idx) => {
    const sheetNum = idx + 1;
    const rId = `rId${sheetNum}`;
    wbSheetsXml.push(`<sheet name="${escapeXml(sheet.name)}" sheetId="${sheetNum}" r:id="${rId}"/>`);
    wbRelsXml.push(`<Relationship Id="${rId}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${sheetNum}.xml"/>`);
    contentTypeOverrides.push(`<Override PartName="/xl/worksheets/sheet${sheetNum}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`);

    const rowsByNum = new Map();
    for (const [ref, cell] of Object.entries(sheet.cells || {})) {
      const parsed = parseCellRef(ref);
      if (!parsed) continue;
      if (!rowsByNum.has(parsed.row)) rowsByNum.set(parsed.row, []);
      rowsByNum.get(parsed.row).push({ col: parsed.col, ref: parsed.canonical, cell });
    }
    const rowHeights = sheet.rowHeights && typeof sheet.rowHeights === "object" ? sheet.rowHeights : {};
    // A row can size the drawing grid even when it contains no cells.
    for (const [key, height] of Object.entries(rowHeights)) {
      const row = Number(key);
      if (Number.isInteger(row) && row >= 1 && row <= MAX_XLSX_ROW && Number.isFinite(Number(height)) && Number(height) > 0 && !rowsByNum.has(row)) {
        rowsByNum.set(row, []);
      }
    }
    const rowXmlParts = [];
    for (const rowNum of [...rowsByNum.keys()].sort((a, b) => a - b)) {
      const cells = rowsByNum.get(rowNum).sort((a, b) => a.col - b.col);
      const cellXml = cells.map(({ ref, cell }) => {
        const styleId = styleRegistry.registerCellStyle(cell?.style);
        const sAttr = styleId > 0 ? ` s="${styleId}"` : "";
        const val = cell.computed !== undefined && cell.computed !== null ? cell.computed : cell.value;
        const trimmedFormula = typeof cell.formula === "string" ? cell.formula.trim() : "";
        const formulaTag = trimmedFormula.startsWith("=")
          ? `<f>${escapeXml(trimmedFormula.slice(1))}</f>`
          : "";
        if (typeof val === "number" && Number.isFinite(val)) {
          const exactNumeric = cell.formula
            ? getExactNumericSourceText(cell.computedNumericText, val)
            : getExactNumericSourceText(cell.numericSourceText, val);
          return `<c r="${ref}"${sAttr}>${formulaTag}<v>${escapeXml(exactNumeric ?? String(val))}</v></c>`;
        }
        if (typeof val === "boolean") {
          return `<c r="${ref}"${sAttr} t="b">${formulaTag}<v>${val ? 1 : 0}</v></c>`;
        }
        if (val === null || val === undefined) {
          if (formulaTag) return `<c r="${ref}"${sAttr}>${formulaTag}</c>`;
          return styleId > 0 ? `<c r="${ref}"${sAttr}/>` : "";
        }
        if (formulaTag) {
          const strVal = String(val);
          const cellType = OOXML_ERROR_VALUES.has(strVal) ? "e" : "str";
          return `<c r="${ref}"${sAttr} t="${cellType}">${formulaTag}<v>${escapeXml(strVal)}</v></c>`;
        }
        const strVal = String(val);
        if (cell.isError === true && OOXML_ERROR_VALUES.has(strVal)) {
          return `<c r="${ref}"${sAttr} t="e"><v>${escapeXml(strVal)}</v></c>`;
        }
        return `<c r="${ref}"${sAttr} t="inlineStr"><is>${openTTag(strVal)}${escapeXml(strVal)}</t></is></c>`;
      }).filter(Boolean).join("");
      const customHt = Number(rowHeights[rowNum] ?? rowHeights[String(rowNum)]);
      const htAttr = Number.isFinite(customHt) && customHt > 0 ? ` ht="${customHt}" customHeight="1"` : "";
      rowXmlParts.push(`<row r="${rowNum}"${htAttr}>${cellXml}</row>`);
    }

    // Column widths
    let colsXml = "";
    if (sheet.columnWidths && typeof sheet.columnWidths === "object") {
      const colTags = [];
      for (const [colKey, widthVal] of Object.entries(sheet.columnWidths)) {
        const w = Number(widthVal);
        if (!Number.isFinite(w) || w <= 0) continue;
        const colIdx = /^\d+$/.test(colKey) ? Number.parseInt(colKey, 10) : (colLettersToIndex(colKey) + 1);
        if (colIdx >= 1) {
          colTags.push(`<col min="${colIdx}" max="${colIdx}" width="${w}" customWidth="1"/>`);
        }
      }
      if (colTags.length > 0) colsXml = `<cols>${colTags.join("")}</cols>`;
    }

    // Freeze panes
    let sheetViewsXml = "";
    const freezeRows = Number(sheet.freeze?.rows ?? sheet.frozenRows ?? 0);
    const freezeCols = Number(sheet.freeze?.cols ?? sheet.frozenCols ?? 0);
    if ((Number.isInteger(freezeRows) && freezeRows > 0) || (Number.isInteger(freezeCols) && freezeCols > 0)) {
      const ySplit = freezeRows > 0 ? ` ySplit="${freezeRows}"` : "";
      const xSplit = freezeCols > 0 ? ` xSplit="${freezeCols}"` : "";
      const topLeft = `${colIndexToLetters(Math.max(0, freezeCols))}${Math.max(1, freezeRows + 1)}`;
      sheetViewsXml = `<sheetViews><sheetView workbookViewId="0"><pane${xSplit}${ySplit} topLeftCell="${topLeft}" activePane="bottomRight" state="frozen"/></sheetView></sheetViews>`;
    }

    // Merged cells
    let mergeCellsXml = "";
    const merges = Array.isArray(sheet.mergedCells) ? sheet.mergedCells.filter((m) => typeof m === "string" && m.includes(":")) : [];
    if (merges.length > 0) {
      mergeCellsXml = `<mergeCells count="${merges.length}">${merges.map((m) => `<mergeCell ref="${escapeXml(m)}"/>`).join("")}</mergeCells>`;
    }

    // DrawingML parts for charts & objects (images, textboxes, checkboxes)
    const rowsForDrawing = drawingRows(rowHeights);
    const charts = Array.isArray(sheet.charts) ? sheet.charts : [];
    const objects = Array.isArray(sheet.objects) ? sheet.objects : [];
    let drawingRefXml = "";
    if (charts.length > 0 || objects.length > 0) {
      const drawingNum = nextDrawingNum++;
      const drawingRels = [];
      const anchorParts = [];
      let drawingRelSeq = 1;
      let shapeIdSeq = 2;

      for (const chart of charts) {
        const chartNum = nextChartNum++;
        const chartRelId = `rId${drawingRelSeq++}`;
        const chartPartPath = `xl/charts/chart${chartNum}.xml`;
        extraEntries.push({ name: chartPartPath, data: Buffer.from(buildChartPartXml(chart), "utf8") });
        contentTypeOverrides.push(`<Override PartName="/${chartPartPath}" ContentType="application/vnd.openxmlformats-officedocument.drawingml.chart+xml"/>`);
        drawingRels.push(`<Relationship Id="${chartRelId}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/chart" Target="../charts/chart${chartNum}.xml"/>`);

        const a = drawingAnchorXml(chart, rowsForDrawing, 480, 300);
        const cNvId = shapeIdSeq++;
        anchorParts.push(`${a.start}
  <xdr:graphicFrame macro="">
    <xdr:nvGraphicFramePr><xdr:cNvPr id="${cNvId}" name="${escapeXml(chart.title || chart.id || `Chart ${chartNum}`)}"/>
      <xdr:cNvGraphicFramePr/>
    </xdr:nvGraphicFramePr>
    <xdr:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/></xdr:xfrm>
    <a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/chart"><c:chart xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" r:id="${chartRelId}"/></a:graphicData></a:graphic>
  </xdr:graphicFrame>
  <xdr:clientData/>
</xdr:${a.kind}>`);
      }

      for (const obj of objects) {
        const a = drawingAnchorXml(obj, rowsForDrawing, 240, 160);
        const cNvId = shapeIdSeq++;
        if (obj.kind === "image") {
          const decoded = decodeImageDataUrl(obj.src);
          let imgRelId = null;
          let blipAttr = "";
          if (decoded) {
            const mediaNum = nextMediaNum++;
            const mediaPath = `xl/media/image${mediaNum}.${decoded.ext}`;
            extraEntries.push({ name: mediaPath, data: decoded.bytes });
            defaultExtensions.set(decoded.ext, decoded.contentType);
            imgRelId = `rId${drawingRelSeq++}`;
            drawingRels.push(`<Relationship Id="${imgRelId}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="../media/image${mediaNum}.${decoded.ext}"/>`);
            blipAttr = `r:embed="${imgRelId}"`;
          } else if (isSafeHttpImageUrl(obj.src)) {
            imgRelId = `rId${drawingRelSeq++}`;
            drawingRels.push(`<Relationship Id="${imgRelId}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="${escapeXml(obj.src.trim())}" TargetMode="External"/>`);
            blipAttr = `r:link="${imgRelId}"`;
          }
          if (blipAttr) {
            anchorParts.push(`${a.start}
  <xdr:pic>
    <xdr:nvPicPr><xdr:cNvPr id="${cNvId}" name="${escapeXml(obj.id || `Image ${cNvId}`)}" descr="${escapeXml(obj.alt || "")}"/><xdr:cNvPicPr><a:picLocks noChangeAspect="1"/></xdr:cNvPicPr></xdr:nvPicPr>
    <xdr:blipFill><a:blip xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" ${blipAttr}/><a:stretch><a:fillRect/></a:stretch></xdr:blipFill>
    <xdr:spPr><a:xfrm><a:off x="${pxToEmu(obj.position?.x)}" y="${pxToEmu(obj.position?.y)}"/><a:ext cx="${pxToEmu(obj.position?.width, 240)}" cy="${pxToEmu(obj.position?.height, 160)}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></xdr:spPr>
  </xdr:pic>
  <xdr:clientData/>
</xdr:${a.kind}>`);
          }
        } else {
          const textContent = obj.kind === "checkbox"
            ? `${obj.checked ? "[x]" : "[ ]"} ${obj.label || ""}`.trim()
            : String(obj.text || "");
          anchorParts.push(`${a.start}
  <xdr:sp macro="" textlink="">
    <xdr:nvSpPr><xdr:cNvPr id="${cNvId}" name="${escapeXml(obj.id || `Shape ${cNvId}`)}"/><xdr:cNvSpPr txBox="1"/></xdr:nvSpPr>
    <xdr:spPr><a:prstGeom prst="rect"><a:avLst/></a:prstGeom><a:solidFill><a:srgbClr val="FFFFFF"/></a:solidFill><a:ln w="9525"><a:solidFill><a:srgbClr val="D0D7DE"/></a:solidFill></a:ln></xdr:spPr>
    <xdr:txBody><a:bodyPr wrap="square"/><a:lstStyle/><a:p><a:r>${openATag(textContent)}${escapeXml(textContent)}</a:t></a:r></a:p></xdr:txBody>
  </xdr:sp>
  <xdr:clientData/>
</xdr:${a.kind}>`);
        }
      }

      if (anchorParts.length > 0) {
        const drawingPath = `xl/drawings/drawing${drawingNum}.xml`;
        const drawingXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<xdr:wsDr xmlns:xdr="http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
${anchorParts.join("\n")}
</xdr:wsDr>`;
        extraEntries.push({ name: drawingPath, data: Buffer.from(drawingXml, "utf8") });
        contentTypeOverrides.push(`<Override PartName="/${drawingPath}" ContentType="application/vnd.openxmlformats-officedocument.drawing+xml"/>`);
        if (drawingRels.length > 0) {
          extraEntries.push({
            name: `xl/drawings/_rels/drawing${drawingNum}.xml.rels`,
            data: Buffer.from(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${drawingRels.join("")}</Relationships>`, "utf8"),
          });
        }
        extraEntries.push({
          name: `xl/worksheets/_rels/sheet${sheetNum}.xml.rels`,
          data: Buffer.from(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rIdDrawing1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/drawing" Target="../drawings/drawing${drawingNum}.xml"/></Relationships>`, "utf8"),
        });
        drawingRefXml = `<drawing r:id="rIdDrawing1"/>`;
      }
    }

    const sheetXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">${sheetViewsXml}${colsXml}<sheetData>${rowXmlParts.join("")}</sheetData>${mergeCellsXml}${drawingRefXml}</worksheet>`;
    extraEntries.push({ name: `xl/worksheets/sheet${sheetNum}.xml`, data: Buffer.from(sheetXml, "utf8") });
  });

  const defaultContentTypesXml = Array.from(defaultExtensions.entries())
    .map(([ext, ct]) => `<Default Extension="${ext}" ContentType="${ct}"/>`)
    .join("\n  ");

  const entries = [
    {
      name: "[Content_Types].xml",
      data: Buffer.from(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  ${defaultContentTypesXml}
  <Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>
  <Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>
  ${contentTypeOverrides.join("\n  ")}
</Types>`, "utf8"),
    },
    {
      name: "_rels/.rels",
      data: Buffer.from(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>
</Relationships>`, "utf8"),
    },
    {
      name: "xl/workbook.xml",
      data: Buffer.from(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <sheets>${wbSheetsXml.join("")}</sheets>
</workbook>`, "utf8"),
    },
    {
      name: "xl/_rels/workbook.xml.rels",
      data: Buffer.from(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  ${wbRelsXml.join("\n  ")}
  <Relationship Id="rIdStyles" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
</Relationships>`, "utf8"),
    },
    {
      name: "xl/styles.xml",
      data: Buffer.from(styleRegistry.toXml(), "utf8"),
    },
    ...extraEntries,
  ];
  return buildBoundedZipBuffer(entries).buffer;
}

function buildDrawingBorderXml(border) {
  if (!border || typeof border !== "object") return "";
  const style = String(border.style || "solid").trim().toLowerCase();
  if (style === "none") return "";
  const widthPx = Number.isFinite(Number(border.width)) ? Math.max(0.5, Number(border.width)) : 1;
  const widthEmu = Math.round(widthPx * EMU_PER_PX);
  const rgb = normalizeHexRgb(border.color) || "000000";
  const dashMap = {
    dashed: `<a:prstDash val="dash"/>`,
    dotted: `<a:prstDash val="dot"/>`,
    solid: `<a:prstDash val="solid"/>`,
    double: `<a:prstDash val="solid"/>`,
  };
  const cmpdAttr = style === "double" ? ` cmpd="dbl"` : "";
  return `<a:ln w="${widthEmu}"${cmpdAttr}><a:solidFill><a:srgbClr val="${rgb}"/></a:solidFill>${dashMap[style] || ""}</a:ln>`;
}

function buildSlideBackgroundXml(background) {
  if (typeof background !== "string" || !background.trim()) return "";
  const trimmed = background.trim();
  const solidHex = normalizeHexRgb(trimmed);
  if (solidHex) {
    return `<p:bg><p:bgPr><a:solidFill><a:srgbClr val="${solidHex}"/></a:solidFill><a:effectLst/></p:bgPr></p:bg>`;
  }
  const gradMatch = trimmed.match(/^linear-gradient\(\s*([^,]+)\s*,\s*([\s\S]+)\)$/i);
  if (gradMatch) {
    const firstPart = gradMatch[1].trim();
    const angleMatch = firstPart.match(/^([+-]?\d+(?:\.\d+)?)deg$/i);
    const angleDeg = angleMatch ? Number(angleMatch[1]) : 180;
    const stopCandidates = angleMatch ? gradMatch[2].split(",") : [firstPart, ...gradMatch[2].split(",")];
    const colors = stopCandidates
      .map((token) => normalizeHexRgb(token.trim().split(/\s+/)[0]))
      .filter(Boolean);
    if (colors.length >= 2) {
      const gsXml = colors.map((rgb, i) => {
        const pos = Math.round((i / (colors.length - 1)) * 100000);
        return `<a:gs pos="${pos}"><a:srgbClr val="${rgb}"/></a:gs>`;
      }).join("");
      const ooxmlAng = Math.round((((angleDeg % 360) + 360) % 360) * 60000);
      return `<p:bg><p:bgPr><a:gradFill><a:gsLst>${gsXml}</a:gsLst><a:lin ang="${ooxmlAng}" scaled="1"/></a:gradFill><a:effectLst/></p:bgPr></p:bg>`;
    }
  }
  return "";
}

function mapPresentationPresetGeom(shapeName) {
  const s = String(shapeName || "rect").trim().toLowerCase();
  if (s === "ellipse" || s === "oval" || s === "circle") return "ellipse";
  if (s === "rounded" || s === "roundrect" || s === "roundedrect") return "roundRect";
  if (s === "callout") return "wedgeRoundRectCallout";
  if (s === "triangle") return "triangle";
  if (s === "diamond") return "diamond";
  if (s === "arrow" || s === "rightarrow") return "rightArrow";
  return "rect";
}

function buildPptxTextBodyXml(el, { defaultColor = "1F2328", defaultFontSizePt = 18 } = {}) {
  const rawText = typeof el.text === "string" ? el.text : "";
  const lines = rawText.split(/\r?\n/);
  const fontSizePt = Number.isFinite(Number(el.fontSize)) && Number(el.fontSize) > 0
    ? Math.min(200, Math.max(6, Number(el.fontSize)))
    : defaultFontSizePt;
  const sz = Math.round(fontSizePt * 100);
  const rgb = normalizeHexRgb(el.color) || defaultColor;
  const rPrAttrs = [`lang="en-US"`, `sz="${sz}"`, `dirty="0"`];
  if (el.bold) rPrAttrs.push(`b="1"`);
  if (el.italic) rPrAttrs.push(`i="1"`);
  if (el.underline) rPrAttrs.push(`u="sng"`);
  const alignMap = { left: "l", center: "ctr", right: "r", justify: "just" };
  const algn = alignMap[String(el.align || el.textAlign || "").trim().toLowerCase()] || "";
  const pPrXml = algn ? `<a:pPr algn="${algn}"/>` : "";
  const fontFamilyXml = typeof el.fontFamily === "string" && el.fontFamily.trim()
    ? `<a:latin typeface="${escapeXml(el.fontFamily.trim().slice(0, 64))}"/>`
    : "";
  const paragraphs = lines.map((line) => (
    `<a:p>${pPrXml}<a:r><a:rPr ${rPrAttrs.join(" ")}><a:solidFill><a:srgbClr val="${rgb}"/></a:solidFill>${fontFamilyXml}</a:rPr>${openATag(line)}${escapeXml(line)}</a:t></a:r></a:p>`
  )).join("");
  return `<p:txBody><a:bodyPr wrap="square"/><a:lstStyle/>${paragraphs}</p:txBody>`;
}

function buildPptxExportBuffer(session) {
  const deck = session.state;
  const aspectRatio = String(deck.aspectRatio || "16:9");
  const slideSize = aspectRatio === "4:3"
    ? { cx: 9144000, cy: 6858000, type: "screen4x3" }
    : (aspectRatio === "16:10"
      ? { cx: 9144000, cy: 5715000, type: "screen16x10" }
      : { cx: 9144000, cy: 5143500, type: "screen16x9" });

  const extraEntries = [];
  const sldIdLst = [];
  const presRels = [
    `<Relationship Id="rIdSlideMaster" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideMaster" Target="slideMasters/slideMaster1.xml"/>`,
  ];
  const overrides = [
    `<Override PartName="/ppt/slideMasters/slideMaster1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideMaster+xml"/>`,
    `<Override PartName="/ppt/slideLayouts/slideLayout1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideLayout+xml"/>`,
    `<Override PartName="/ppt/theme/theme1.xml" ContentType="application/vnd.openxmlformats-officedocument.theme+xml"/>`,
  ];
  const defaultExtensions = new Map([
    ["rels", "application/vnd.openxmlformats-package.relationships+xml"],
    ["xml", "application/xml"],
  ]);

  let nextMediaNum = 1;
  let nextChartNum = 1;

  deck.slides.forEach((slide, idx) => {
    const n = idx + 1;
    const rId = `rId${n}`;
    sldIdLst.push(`<p:sldId id="${255 + n}" r:id="${rId}"/>`);
    presRels.push(`<Relationship Id="${rId}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide${n}.xml"/>`);
    overrides.push(`<Override PartName="/ppt/slides/slide${n}.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/>`);

    const slideRels = [
      `<Relationship Id="rIdLayout" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../slideLayouts/slideLayout1.xml"/>`,
    ];
    let slideRelSeq = 1;
    let elementIdSeq = 2;

    const elementsXml = (slide.elements || []).map((el) => {
      const cNvId = elementIdSeq++;
      const xEmu = pxToEmu(el.x, 0);
      const yEmu = pxToEmu(el.y, 0);
      const cxEmu = Math.max(EMU_PER_PX, pxToEmu(el.width, 320));
      const cyEmu = Math.max(EMU_PER_PX, pxToEmu(el.height, 180));
      const rotAttr = Number.isFinite(Number(el.rotation)) && Number(el.rotation) !== 0
        ? ` rot="${Math.round(Number(el.rotation) * 60000)}"`
        : "";
      const xfrmXml = `<a:xfrm${rotAttr}><a:off x="${xEmu}" y="${yEmu}"/><a:ext cx="${cxEmu}" cy="${cyEmu}"/></a:xfrm>`;
      const borderLnXml = buildDrawingBorderXml(el.border);

      if (el.kind === "image") {
        const decoded = decodeImageDataUrl(el.src);
        let blipAttr = "";
        if (decoded) {
          const mediaNum = nextMediaNum++;
          const mediaPath = `ppt/media/image${mediaNum}.${decoded.ext}`;
          extraEntries.push({ name: mediaPath, data: decoded.bytes });
          defaultExtensions.set(decoded.ext, decoded.contentType);
          const relId = `rIdImg${slideRelSeq++}`;
          slideRels.push(`<Relationship Id="${relId}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="../media/image${mediaNum}.${decoded.ext}"/>`);
          blipAttr = `r:embed="${relId}"`;
        } else if (isSafeHttpImageUrl(el.src)) {
          const relId = `rIdImg${slideRelSeq++}`;
          slideRels.push(`<Relationship Id="${relId}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="${escapeXml(el.src.trim())}" TargetMode="External"/>`);
          blipAttr = `r:link="${relId}"`;
        }
        const crop = el.crop && typeof el.crop === "object" ? el.crop : null;
        const srcRectAttrs = [];
        if (crop) {
          const l = Math.round(Math.max(0, Math.min(1, Number(crop.left) || 0)) * 100000);
          const t = Math.round(Math.max(0, Math.min(1, Number(crop.top) || 0)) * 100000);
          const r = Math.round(Math.max(0, Math.min(1, Number(crop.right) || 0)) * 100000);
          const b = Math.round(Math.max(0, Math.min(1, Number(crop.bottom) || 0)) * 100000);
          if (l > 0) srcRectAttrs.push(`l="${l}"`);
          if (t > 0) srcRectAttrs.push(`t="${t}"`);
          if (r > 0) srcRectAttrs.push(`r="${r}"`);
          if (b > 0) srcRectAttrs.push(`b="${b}"`);
        }
        const srcRectXml = srcRectAttrs.length > 0 ? `<a:srcRect ${srcRectAttrs.join(" ")}/>` : "";
        return `<p:pic>
  <p:nvPicPr><p:cNvPr id="${cNvId}" name="${escapeXml(el.id || `Picture ${cNvId}`)}" descr="${escapeXml(el.alt || "")}"/><p:cNvPicPr><a:picLocks noChangeAspect="1"/></p:cNvPicPr><p:nvPr/></p:nvPicPr>
  <p:blipFill>${blipAttr ? `<a:blip ${blipAttr}/>` : `<a:blip/>`}${srcRectXml}<a:stretch><a:fillRect/></a:stretch></p:blipFill>
  <p:spPr>${xfrmXml}<a:prstGeom prst="rect"><a:avLst/></a:prstGeom>${borderLnXml}</p:spPr>
</p:pic>`;
      }

      if (el.kind === "chart") {
        const chartNum = nextChartNum++;
        const chartPartPath = `ppt/charts/chart${chartNum}.xml`;
        extraEntries.push({ name: chartPartPath, data: Buffer.from(buildChartPartXml(el), "utf8") });
        overrides.push(`<Override PartName="/${chartPartPath}" ContentType="application/vnd.openxmlformats-officedocument.drawingml.chart+xml"/>`);
        const relId = `rIdChart${slideRelSeq++}`;
        slideRels.push(`<Relationship Id="${relId}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/chart" Target="../charts/chart${chartNum}.xml"/>`);
        return `<p:graphicFrame>
  <p:nvGraphicFramePr><p:cNvPr id="${cNvId}" name="${escapeXml(el.title || el.id || `Chart ${chartNum}`)}"/><p:cNvGraphicFramePr/><p:nvPr/></p:nvGraphicFramePr>
  <p:xfrm${rotAttr}><a:off x="${xEmu}" y="${yEmu}"/><a:ext cx="${cxEmu}" cy="${cyEmu}"/></p:xfrm>
  <a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/chart"><c:chart xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" r:id="${relId}"/></a:graphicData></a:graphic>
</p:graphicFrame>`;
      }

      if (el.kind === "shape") {
        const prst = mapPresentationPresetGeom(el.shape);
        const fillHex = normalizeHexRgb(el.fill);
        const fillXml = fillHex ? `<a:solidFill><a:srgbClr val="${fillHex}"/></a:solidFill>` : `<a:noFill/>`;
        const txBodyXml = typeof el.text === "string" && el.text.length > 0
          ? buildPptxTextBodyXml(el, { defaultColor: "1F2328", defaultFontSizePt: 16 })
          : "";
        return `<p:sp>
  <p:nvSpPr><p:cNvPr id="${cNvId}" name="${escapeXml(el.id || `Shape ${cNvId}`)}"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>
  <p:spPr>${xfrmXml}<a:prstGeom prst="${prst}"><a:avLst/></a:prstGeom>${fillXml}${borderLnXml}</p:spPr>
  ${txBodyXml}
</p:sp>`;
      }

      // Text element
      const fillHex = normalizeHexRgb(el.fill);
      const fillXml = fillHex ? `<a:solidFill><a:srgbClr val="${fillHex}"/></a:solidFill>` : `<a:noFill/>`;
      return `<p:sp>
  <p:nvSpPr><p:cNvPr id="${cNvId}" name="${escapeXml(el.id || `TextBox ${cNvId}`)}"/><p:cNvSpPr txBox="1"/><p:nvPr/></p:nvSpPr>
  <p:spPr>${xfrmXml}<a:prstGeom prst="rect"><a:avLst/></a:prstGeom>${fillXml}${borderLnXml}</p:spPr>
  ${buildPptxTextBodyXml(el)}
</p:sp>`;
    }).join("\n");

    const bgXml = buildSlideBackgroundXml(slide.background);
    const slideXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">
  <p:cSld>${bgXml}<p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr>${elementsXml}</p:spTree></p:cSld>
</p:sld>`;
    extraEntries.push({ name: `ppt/slides/slide${n}.xml`, data: Buffer.from(slideXml, "utf8") });

    if (slide.speakerNotes) {
      overrides.push(`<Override PartName="/ppt/notesSlides/notesSlide${n}.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.notesSlide+xml"/>`);
      const notesParagraphs = String(slide.speakerNotes)
        .split(/\r?\n/)
        .map((line) => `<a:p><a:r>${openATag(line)}${escapeXml(line)}</a:t></a:r></a:p>`)
        .join("");
      const notesXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:notes xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">
  <p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/><p:sp><p:nvSpPr><p:cNvPr id="2" name="Notes Placeholder"/><p:cNvSpPr/><p:nvPr><p:ph type="body" idx="1"/></p:nvPr></p:nvSpPr><p:spPr/><p:txBody><a:bodyPr/><a:lstStyle/>${notesParagraphs}</p:txBody></p:sp></p:spTree></p:cSld>
</p:notes>`;
      extraEntries.push({ name: `ppt/notesSlides/notesSlide${n}.xml`, data: Buffer.from(notesXml, "utf8") });
      slideRels.push(`<Relationship Id="rIdNotes" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/notesSlide" Target="../notesSlides/notesSlide${n}.xml"/>`);
    }

    extraEntries.push({
      name: `ppt/slides/_rels/slide${n}.xml.rels`,
      data: Buffer.from(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${slideRels.join("")}</Relationships>`, "utf8"),
    });
  });

  // Minimal valid SlideMaster, SlideLayout, and Theme for full PowerPoint/Keynote/LibreOffice compatibility
  const slideMasterXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:sldMaster xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">
  <p:cSld><p:bg><p:bgPr><a:solidFill><a:srgbClr val="FFFFFF"/></a:solidFill><a:effectLst/></p:bgPr></p:bg><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/></p:spTree></p:cSld>
  <p:clrMap bg1="lt1" tx1="dk1" bg2="lt2" tx2="dk2" accent1="accent1" accent2="accent2" accent3="accent3" accent4="accent4" accent5="accent5" accent6="accent6" hlink="hlink" folHlink="folHlink"/>
  <p:sldLayoutIdLst><p:sldLayoutId id="2147483649" r:id="rIdLayout1"/></p:sldLayoutIdLst>
</p:sldMaster>`;
  const slideMasterRelsXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rIdLayout1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../slideLayouts/slideLayout1.xml"/>
  <Relationship Id="rIdTheme1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/theme" Target="../theme/theme1.xml"/>
</Relationships>`;
  const slideLayoutXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:sldLayout xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" type="blank">
  <p:cSld name="Blank"><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/></p:spTree></p:cSld>
</p:sldLayout>`;
  const slideLayoutRelsXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rIdMaster1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideMaster" Target="../slideMasters/slideMaster1.xml"/>
</Relationships>`;
  const themeXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<a:theme xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" name="MiniCode Theme">
  <a:themeElements>
    <a:clrScheme name="Office">
      <a:dk1><a:srgbClr val="000000"/></a:dk1><a:lt1><a:srgbClr val="FFFFFF"/></a:lt1>
      <a:dk2><a:srgbClr val="1F497D"/></a:dk2><a:lt2><a:srgbClr val="EEECE1"/></a:lt2>
      <a:accent1><a:srgbClr val="4472C4"/></a:accent1><a:accent2><a:srgbClr val="ED7D31"/></a:accent2>
      <a:accent3><a:srgbClr val="A5A5A5"/></a:accent3><a:accent4><a:srgbClr val="FFC000"/></a:accent4>
      <a:accent5><a:srgbClr val="5B9BD5"/></a:accent5><a:accent6><a:srgbClr val="70AD47"/></a:accent6>
      <a:hlink><a:srgbClr val="0563C1"/></a:hlink><a:folHlink><a:srgbClr val="954F72"/></a:folHlink>
    </a:clrScheme>
    <a:fontScheme name="Office">
      <a:majorFont><a:latin typeface="Calibri"/><a:ea typeface=""/><a:cs typeface=""/></a:majorFont>
      <a:minorFont><a:latin typeface="Calibri"/><a:ea typeface=""/><a:cs typeface=""/></a:minorFont>
    </a:fontScheme>
    <a:fmtScheme name="Office">
      <a:fillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:fillStyleLst>
      <a:lnStyleLst><a:ln w="9525"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln></a:lnStyleLst>
      <a:effectStyleLst><a:effectStyle><a:effectLst/></a:effectStyle></a:effectStyleLst>
      <a:bgFillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:bgFillStyleLst>
    </a:fmtScheme>
  </a:themeElements>
</a:theme>`;

  const defaultContentTypesXml = Array.from(defaultExtensions.entries())
    .map(([ext, ct]) => `<Default Extension="${ext}" ContentType="${ct}"/>`)
    .join("\n  ");

  const entries = [
    {
      name: "[Content_Types].xml",
      data: Buffer.from(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  ${defaultContentTypesXml}
  <Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/>
  ${overrides.join("\n  ")}
</Types>`, "utf8"),
    },
    {
      name: "_rels/.rels",
      data: Buffer.from(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="ppt/presentation.xml"/>
</Relationships>`, "utf8"),
    },
    {
      name: "ppt/presentation.xml",
      data: Buffer.from(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <p:sldMasterIdLst><p:sldMasterId id="2147483648" r:id="rIdSlideMaster"/></p:sldMasterIdLst>
  <p:sldIdLst>${sldIdLst.join("")}</p:sldIdLst>
  <p:sldSz cx="${slideSize.cx}" cy="${slideSize.cy}" type="${slideSize.type}"/>
  <p:notesSz cx="6858000" cy="9144000"/>
</p:presentation>`, "utf8"),
    },
    {
      name: "ppt/_rels/presentation.xml.rels",
      data: Buffer.from(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${presRels.join("")}</Relationships>`, "utf8"),
    },
    { name: "ppt/slideMasters/slideMaster1.xml", data: Buffer.from(slideMasterXml, "utf8") },
    { name: "ppt/slideMasters/_rels/slideMaster1.xml.rels", data: Buffer.from(slideMasterRelsXml, "utf8") },
    { name: "ppt/slideLayouts/slideLayout1.xml", data: Buffer.from(slideLayoutXml, "utf8") },
    { name: "ppt/slideLayouts/_rels/slideLayout1.xml.rels", data: Buffer.from(slideLayoutRelsXml, "utf8") },
    { name: "ppt/theme/theme1.xml", data: Buffer.from(themeXml, "utf8") },
    ...extraEntries,
  ];
  return buildBoundedZipBuffer(entries).buffer;
}

function buildPresentationHtmlExport(session) {
  const deck = session.state;
  const aspectRatio = String(deck.aspectRatio || "16:9");
  const slideHeightPx = aspectRatio === "4:3" ? 720 : (aspectRatio === "16:10" ? 600 : 540);
  const sections = deck.slides.map((slide, idx) => {
    const items = (slide.elements || []).map((el) => {
      const left = Number.isFinite(Number(el.x)) ? Number(el.x) : 0;
      const top = Number.isFinite(Number(el.y)) ? Number(el.y) : 0;
      const width = Number.isFinite(Number(el.width)) ? Number(el.width) : 320;
      const height = Number.isFinite(Number(el.height)) ? Number(el.height) : 180;
      const borderCss = el.border && el.border.style !== "none"
        ? `border:${Number(el.border.width) || 1}px ${escapeHtml(el.border.style || "solid")} ${escapeHtml(sanitizeCssBackground(el.border.color || "#000000"))};`
        : "";
      const baseStyle = `position:absolute;left:${left}px;top:${top}px;width:${width}px;height:${height}px;box-sizing:border-box;${borderCss}`;
      if (el.kind === "image") {
        const safeSrc = decodeImageDataUrl(el.src) || isSafeHttpImageUrl(el.src) ? el.src.trim() : "";
        const crop = el.crop && typeof el.crop === "object"
          ? `clip-path:inset(${Math.round((Number(el.crop.top) || 0) * 100)}% ${Math.round((Number(el.crop.right) || 0) * 100)}% ${Math.round((Number(el.crop.bottom) || 0) * 100)}% ${Math.round((Number(el.crop.left) || 0) * 100)}%);`
          : "";
        return safeSrc
          ? `<img class="el el-image" src="${escapeHtml(safeSrc)}" alt="${escapeHtml(el.alt || "")}" style="${baseStyle}object-fit:cover;${crop}"/>`
          : `<div class="el el-image" style="${baseStyle}">${escapeHtml(el.alt || "")}</div>`;
      }
      if (el.kind === "shape") {
        const fill = el.fill ? `background:${escapeHtml(sanitizeCssBackground(el.fill))};` : "";
        const radius = el.shape === "ellipse" ? "border-radius:50%;" : (el.shape === "rounded" ? "border-radius:12px;" : "");
        const color = el.color ? `color:${escapeHtml(sanitizeCssBackground(el.color))};` : "";
        return `<div class="el el-shape" data-shape="${escapeHtml(el.shape || "rect")}" style="${baseStyle}${fill}${radius}${color}display:flex;align-items:center;justify-content:center;">${escapeHtml(el.text || "")}</div>`;
      }
      if (el.kind === "chart") {
        const { categories, seriesList } = normalizeOoxmlChartSeries(el);
        const vals = seriesList[0]?.values || [0];
        const maxVal = Math.max(1, ...vals.map((v) => Math.abs(v)));
        const bars = vals.map((v, bi) => {
          const bh = Math.max(2, Math.round((Math.abs(v) / maxVal) * 70));
          const bw = Math.max(8, Math.floor(180 / Math.max(1, vals.length)) - 4);
          const bx = 10 + bi * (bw + 4);
          const fill = (seriesList[0]?.pointColors?.[bi]) || seriesList[0]?.color || "4472C4";
          return `<rect x="${bx}" y="${85 - bh}" width="${bw}" height="${bh}" fill="#${fill}"><title>${escapeHtml(`${categories[bi] || ""}: ${v}`)}</title></rect>`;
        }).join("");
        return `<figure class="el el-chart" data-chart-type="${escapeHtml(el.chartType || "bar")}" style="${baseStyle}margin:0;padding:8px;"><figcaption>${escapeHtml(el.title || "")}</figcaption><svg viewBox="0 0 200 100" width="100%" height="85%">${bars}</svg></figure>`;
      }
      const color = el.color ? `color:${escapeHtml(sanitizeCssBackground(el.color))};` : "";
      const fill = el.fill ? `background:${escapeHtml(sanitizeCssBackground(el.fill))};` : "";
      const fontSize = Number.isFinite(Number(el.fontSize)) ? `font-size:${Number(el.fontSize)}px;` : "";
      const weight = el.bold ? "font-weight:700;" : "";
      return `<div class="el el-text" style="${baseStyle}${fill}${color}${fontSize}${weight}white-space:pre-wrap;">${escapeHtml(el.text || "")}</div>`;
    }).join("\n");
    const notes = slide.speakerNotes
      ? `<aside class="notes">${escapeHtml(slide.speakerNotes)}</aside>`
      : "";
    return `<section class="slide" data-index="${idx}" style="position:relative;width:960px;height:${slideHeightPx}px;overflow:hidden;background:${escapeHtml(sanitizeCssBackground(slide.background))}">${items}${notes}</section>`;
  }).join("\n");
  return `<!doctype html><html><head><meta charset="utf-8"><title>${escapeHtml(session.title)}</title></head><body>${sections}</body></html>\n`;
}

// ---------------------------------------------------------------------------
// OpenXML (.xlsx / .pptx) & RFC-4180 CSV/TSV Importers & Disk Persistence (FE-004 / FE-006)
// ---------------------------------------------------------------------------

const MAX_ZIP_ENTRIES = 2048;
const MAX_ZIP_ENTRY_BYTES = 16 * 1024 * 1024;
const MAX_ZIP_TOTAL_BYTES = 64 * 1024 * 1024;
const MAX_DELIMITED_COLS = 500;
const MAX_DELIMITED_CELLS = 100_000;

function sha256Hex(buffer) {
  return crypto.createHash("sha256").update(buffer).digest("hex");
}

function decodeXmlEntities(text) {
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

function parseXmlAttrs(attrSource) {
  const attrs = {};
  const re = /([A-Za-z0-9_:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  let m;
  while ((m = re.exec(attrSource || "")) !== null) {
    attrs[m[1]] = decodeXmlEntities(m[2] !== undefined ? m[2] : m[3]);
  }
  return attrs;
}

function readZipEntries(buffer) {
  const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
  if (buf.length < 22) {
    throw makeHostError("Invalid Office archive: file is too small to be a ZIP package.", "ERR_IMPORT_FAILED");
  }
  // Locate End of Central Directory (EOCD: 0x06054b50)
  const searchStart = Math.max(0, buf.length - 65557);
  let eocdOffset = -1;
  for (let i = buf.length - 22; i >= searchStart; i -= 1) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) {
    throw makeHostError("Invalid Office archive: missing ZIP central directory.", "ERR_IMPORT_FAILED");
  }

  const totalEntries = buf.readUInt16LE(eocdOffset + 10);
  const cdSize = buf.readUInt32LE(eocdOffset + 12);
  const cdOffset = buf.readUInt32LE(eocdOffset + 16);
  if (totalEntries > MAX_ZIP_ENTRIES) {
    throw makeHostError(`Archive exceeds maximum entry limit (${MAX_ZIP_ENTRIES}).`, "ERR_IMPORT_FAILED");
  }
  if (cdOffset + cdSize > buf.length) {
    throw makeHostError("Corrupted ZIP central directory bounds.", "ERR_IMPORT_FAILED");
  }

  const entries = new Map();
  let offset = cdOffset;
  let totalUncompressed = 0;

  for (let i = 0; i < totalEntries; i += 1) {
    if (offset + 46 > buf.length || buf.readUInt32LE(offset) !== 0x02014b50) {
      throw makeHostError("Corrupted ZIP central directory entry.", "ERR_IMPORT_FAILED");
    }
    const method = buf.readUInt16LE(offset + 10);
    const compressedSize = buf.readUInt32LE(offset + 20);
    const uncompressedSize = buf.readUInt32LE(offset + 24);
    const nameLen = buf.readUInt16LE(offset + 28);
    const extraLen = buf.readUInt16LE(offset + 30);
    const commentLen = buf.readUInt16LE(offset + 32);
    const localOffset = buf.readUInt32LE(offset + 42);

    const rawName = buf.subarray(offset + 46, offset + 46 + nameLen).toString("utf8");
    const normName = rawName.replace(/\\/g, "/").replace(/^\/+/, "");
    offset += 46 + nameLen + extraLen + commentLen;

    if (!normName || normName.endsWith("/") || normName.includes("..")) continue;
    if (uncompressedSize > MAX_ZIP_ENTRY_BYTES) {
      throw makeHostError(`Archive entry '${normName}' exceeds size limit.`, "ERR_IMPORT_FAILED");
    }
    if (localOffset + 30 > buf.length || buf.readUInt32LE(localOffset) !== 0x04034b50) {
      throw makeHostError(`Corrupted ZIP local header for '${normName}'.`, "ERR_IMPORT_FAILED");
    }
    const localNameLen = buf.readUInt16LE(localOffset + 26);
    const localExtraLen = buf.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + localNameLen + localExtraLen;
    const dataEnd = dataStart + compressedSize;
    if (dataEnd > buf.length) {
      throw makeHostError(`Truncated ZIP entry payload for '${normName}'.`, "ERR_IMPORT_FAILED");
    }
    const slice = buf.subarray(dataStart, dataEnd);
    let content;
    if (method === 0) {
      content = Buffer.from(slice);
    } else if (method === 8) {
      content = zlib.inflateRawSync(slice, { maxOutputLength: MAX_ZIP_ENTRY_BYTES });
    } else {
      throw makeHostError(`Unsupported ZIP compression method ${method} for '${normName}'.`, "ERR_IMPORT_FAILED");
    }
    totalUncompressed += content.length;
    if (totalUncompressed > MAX_ZIP_TOTAL_BYTES) {
      throw makeHostError("Archive uncompressed size exceeds safety budget.", "ERR_IMPORT_FAILED");
    }
    entries.set(normName, content);
  }
  return entries;
}

function resolveZipRelativePath(basePartPath, target) {
  const cleanTarget = String(target || "").replace(/\\/g, "/");
  if (!cleanTarget) return "";
  if (cleanTarget.startsWith("/")) return cleanTarget.replace(/^\/+/, "");
  const baseDir = basePartPath.includes("/") ? basePartPath.slice(0, basePartPath.lastIndexOf("/") + 1) : "";
  const joined = `${baseDir}${cleanTarget}`;
  const parts = [];
  for (const seg of joined.split("/")) {
    if (!seg || seg === ".") continue;
    if (seg === "..") parts.pop();
    else parts.push(seg);
  }
  return parts.join("/");
}

// The editor rewrites the package on save. Reject incomplete XML before
// the content extractors can turn a damaged part into an empty sheet or slide.
function readOfficeXml(entries, part, root, visit, onText) {
  const bytes = entries.get(part);
  if (!bytes?.length) throw makeHostError(`Invalid Office file: missing or empty ${part}.`, "ERR_IMPORT_FAILED");
  const { SaxesParser } = require("saxes");
  const parser = new SaxesParser();
  const stack = [];
  parser.on("opentag", ({ name, attributes }) => {
    if (!stack.length && name !== root) throw new Error(`expected ${root}`);
    visit?.(name, attributes, stack);
    stack.push(name);
  });
  parser.on("closetag", () => stack.pop());
  if (onText) {
    parser.on("text", text => onText(text, stack));
    parser.on("cdata", text => onText(text, stack));
  }
  try {
    const xml = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    parser.write(xml).close();
    return xml;
  } catch (error) {
    throw makeHostError(`Invalid XML in ${part}: ${error.message}`, "ERR_IMPORT_FAILED");
  }
}

function resolveOfficePart(source, relations, id, type) {
  const rel = relations.get(id);
  if (!rel?.type.endsWith("/" + type) || (rel.targetMode && rel.targetMode !== "Internal")) {
    throw makeHostError(`Invalid Office file: unresolved ${type} relationship in ${source}.`, "ERR_IMPORT_FAILED");
  }
  return resolveZipRelativePath(source, rel.target);
}

function readOfficeImage(entries, source, relations, attrs) {
  if (attrs["r:embed"] !== undefined) {
    const path = resolveOfficePart(source, relations, attrs["r:embed"], "image");
    const bytes = entries.get(path);
    if (!bytes?.length) throw makeHostError(`Invalid Office file: missing or empty ${path}.`, "ERR_IMPORT_FAILED");
    return `data:${guessImageMimeFromPath(path)};base64,${bytes.toString("base64")}`;
  }
  const link = relations.get(attrs["r:link"]);
  return link && isSafeHttpImageUrl(link.target) ? link.target : "";
}

function readOfficeChart(entries, source, relations, attrs, id) {
  const path = resolveOfficePart(source, relations, parseXmlAttrs(attrs)["r:id"], "chart");
  return parseChartPartXml(readOfficeXml(entries, path, "c:chartSpace"), id);
}

function readOfficeManifest(entries, workbook) {
  const main = workbook ? "xl/workbook.xml" : "ppt/presentation.xml";
  const root = workbook ? "workbook" : "p:presentation";
  const list = workbook ? "sheets" : "p:sldIdLst";
  const item = workbook ? "sheet" : "p:sldId";
  const type = workbook ? "worksheet" : "slide";
  const relations = parseRelsXml(entries, main);
  const parts = [];
  const seen = new Set();
  const xml = readOfficeXml(entries, main, root, (name, attrs, stack) => {
    if (name !== item || stack.length !== 2 || stack[1] !== list) return;
    const path = resolveOfficePart(main, relations, attrs["r:id"], type);
    if (seen.has(path)) throw new Error(`duplicate ${type} reference`);
    seen.add(path);
    parts.push({ path, name: attrs.name });
  });
  return { xml, parts };
}

function parseRelsXml(entries, source) {
  const map = new Map();
  const part = source.replace(/([^/]+)$/, "_rels/$1.rels");
  if (!entries.has(part)) return map;
  readOfficeXml(entries, part, "Relationships", (name, attrs, stack) => {
    if (name !== "Relationship" || stack.length !== 1) return;
    if (!attrs.Id || !attrs.Target || map.has(attrs.Id)) throw new Error("invalid relationship");
    map.set(attrs.Id, { id: attrs.Id, type: attrs.Type || "", target: attrs.Target, targetMode: attrs.TargetMode });
  });
  return map;
}

function guessImageMimeFromPath(entryPath) {
  const lower = String(entryPath || "").toLowerCase();
  if (lower.endsWith(".jpg") || lower.endsWith(".jpeg")) return "image/jpeg";
  if (lower.endsWith(".gif")) return "image/gif";
  if (lower.endsWith(".webp")) return "image/webp";
  if (lower.endsWith(".svg")) return "image/svg+xml";
  if (lower.endsWith(".bmp")) return "image/bmp";
  return "image/png";
}

function parseChartPartXml(xmlText, fallbackId = "chart-1") {
  const hasPie = /<c:pieChart\b/i.test(xmlText);
  const hasScatter = /<c:scatterChart\b/i.test(xmlText);
  const hasLine = /<c:lineChart\b/i.test(xmlText);
  const hasBar = /<c:barChart\b/i.test(xmlText);
  const hasArea = /<c:areaChart\b/i.test(xmlText);

  let chartType = "bar";
  if (hasBar && hasLine) chartType = "combo";
  else if (hasPie) chartType = "pie";
  else if (hasScatter) chartType = "scatter";
  else if (hasLine) chartType = "line";
  else if (hasArea) chartType = "area";
  else if (hasBar) {
    if (/<c:barDir\b[^>]*val="bar"/i.test(xmlText)) chartType = "funnel";
    else if (/<c:gapWidth\b[^>]*val="0"/i.test(xmlText)) chartType = "histogram";
    else chartType = "bar";
  }

  let title = "";
  const titleMatch = xmlText.match(/<c:title\b[\s\S]*?<\/c:title>/i);
  if (titleMatch) {
    const parts = [];
    const tRe = /<a:t(?:\s[^>]*)?(?<!\/)>([\s\S]*?)<\/a:t>/g;
    let tm;
    while ((tm = tRe.exec(titleMatch[0])) !== null) {
      parts.push(decodeXmlEntities(tm[1]));
    }
    title = parts.join("");
  }

  const extractPts = (block) => {
    const pts = [];
    const ptRe = /<c:pt\b[^>]*idx="(\d+)"[^>]*>[\s\S]*?<c:v>([\s\S]*?)<\/c:v>[\s\S]*?<\/c:pt>/g;
    let pm;
    while ((pm = ptRe.exec(block || "")) !== null) {
      pts.push({ idx: Number.parseInt(pm[1], 10), val: decodeXmlEntities(pm[2]) });
    }
    pts.sort((a, b) => a.idx - b.idx);
    return pts.map((p) => p.val);
  };

  const serBlocks = [];
  const serRe = /<c:ser\b[\s\S]*?<\/c:ser>/g;
  let sm;
  while ((sm = serRe.exec(xmlText)) !== null) {
    serBlocks.push(sm[0]);
  }

  const series = [];
  if (serBlocks.length === 1) {
    const block = serBlocks[0];
    const cats = extractPts((block.match(/<c:cat\b[\s\S]*?<\/c:cat>/) || [])[0] || "");
    const vals = extractPts((block.match(/<c:val\b[\s\S]*?<\/c:val>/) || [])[0] || "");
    const xVals = extractPts((block.match(/<c:xVal\b[\s\S]*?<\/c:xVal>/) || [])[0] || "");
    const yVals = extractPts((block.match(/<c:yVal\b[\s\S]*?<\/c:yVal>/) || [])[0] || "");
    const pointColors = new Map();
    const dPtRe = /<c:dPt\b[\s\S]*?<c:idx\b[^>]*val="(\d+)"[\s\S]*?<a:srgbClr\b[^>]*val="([0-9A-Fa-f]{6})"[\s\S]*?<\/c:dPt>/g;
    let dm;
    while ((dm = dPtRe.exec(block)) !== null) {
      pointColors.set(Number.parseInt(dm[1], 10), `#${dm[2]}`);
    }
    if (chartType === "scatter" && yVals.length > 0) {
      yVals.forEach((yv, i) => {
        series.push({
          label: xVals[i] ?? String(i + 1),
          x: Number(xVals[i] ?? i + 1),
          y: Number(yv) || 0,
          value: Number(yv) || 0,
        });
      });
    } else {
      const len = Math.max(cats.length, vals.length);
      for (let i = 0; i < len; i += 1) {
        const ptColor = pointColors.get(i);
        series.push({
          label: cats[i] || `Item ${i + 1}`,
          value: Number(vals[i]) || 0,
          ...(ptColor ? { color: ptColor } : {}),
        });
      }
    }
  } else if (serBlocks.length > 1) {
    const firstCats = extractPts((serBlocks[0].match(/<c:cat\b[\s\S]*?<\/c:cat>/) || [])[0] || "");
    const firstVals = extractPts((serBlocks[0].match(/<c:val\b[\s\S]*?<\/c:val>/) || [])[0] || "");
    const len = Math.max(firstCats.length, firstVals.length);
    for (let i = 0; i < len; i += 1) {
      series.push({
        label: firstCats[i] || `Item ${i + 1}`,
        value: Number(firstVals[i]) || 0,
      });
    }
  }

  return {
    id: fallbackId,
    type: SUPPORTED_CHART_TYPE_SET.has(chartType) ? chartType : "bar",
    chartType: SUPPORTED_CHART_TYPE_SET.has(chartType) ? chartType : "bar",
    title,
    series,
  };
}

function parseXlsxStylesXml(stylesXml) {
  if (!stylesXml) return () => null;
  const numFmts = new Map([
    [9, "percent"],
    [10, "percent"],
    [14, "date"],
    [15, "date"],
    [16, "date"],
    [17, "date"],
    [22, "date"],
    [44, "currency"],
  ]);
  const numFmtRe = /<numFmt\b([^>]*)\/?>/g;
  let m;
  while ((m = numFmtRe.exec(stylesXml)) !== null) {
    const attrs = parseXmlAttrs(m[1]);
    const id = Number.parseInt(attrs.numFmtId, 10);
    if (Number.isInteger(id) && attrs.formatCode) {
      const code = attrs.formatCode;
      if (code.includes("%")) numFmts.set(id, "percent");
      else if (code.includes("$") || code.includes("¥") || code.includes("€")) numFmts.set(id, "currency");
      else if (/[ymd]{2,}/i.test(code)) numFmts.set(id, "date");
      else numFmts.set(id, code);
    }
  }

  const fonts = [];
  const fontsBlock = (stylesXml.match(/<fonts\b[^>]*>([\s\S]*?)<\/fonts>/) || [])[1] || "";
  const fontRe = /<font\b[^>]*>([\s\S]*?)<\/font>/g;
  while ((m = fontRe.exec(fontsBlock)) !== null) {
    const inner = m[1];
    const bold = /<b(?:\s*\/|\s+val="(?:1|true)"\s*\/)?>/i.test(inner);
    const italic = /<i(?:\s*\/|\s+val="(?:1|true)"\s*\/)?>/i.test(inner);
    const underline = /<u(?:\s*\/|\s+val="[^"]+"\s*\/)?>/i.test(inner);
    const strike = /<strike(?:\s*\/|\s+val="(?:1|true)"\s*\/)?>/i.test(inner);
    const szMatch = inner.match(/<sz\b[^>]*val="([^"]+)"/);
    const nameMatch = inner.match(/<name\b[^>]*val="([^"]+)"/);
    const colorMatch = inner.match(/<color\b[^>]*rgb="([0-9A-Fa-f]{6,8})"/);
    const rgb = colorMatch ? colorMatch[1].slice(-6).toUpperCase() : null;
    fonts.push({
      ...(bold ? { bold: true } : {}),
      ...(italic ? { italic: true } : {}),
      ...(underline ? { underline: true } : {}),
      ...(strike ? { strike: true } : {}),
      ...(szMatch && Number(szMatch[1]) !== 11 ? { fontSize: Number(szMatch[1]) } : {}),
      ...(nameMatch && nameMatch[1] !== "Calibri" ? { fontFamily: decodeXmlEntities(nameMatch[1]) } : {}),
      ...(rgb ? { color: `#${rgb}` } : {}),
    });
  }

  const fills = [];
  const fillsBlock = (stylesXml.match(/<fills\b[^>]*>([\s\S]*?)<\/fills>/) || [])[1] || "";
  const fillRe = /<fill\b[^>]*>([\s\S]*?)<\/fill>/g;
  while ((m = fillRe.exec(fillsBlock)) !== null) {
    const inner = m[1];
    const solid = /patternType="solid"/i.test(inner);
    const fgMatch = inner.match(/<fgColor\b[^>]*rgb="([0-9A-Fa-f]{6,8})"/);
    const rgb = solid && fgMatch ? fgMatch[1].slice(-6).toUpperCase() : null;
    fills.push(rgb ? { background: `#${rgb}` } : {});
  }

  const xfs = [];
  const cellXfsBlock = (stylesXml.match(/<cellXfs\b[^>]*>([\s\S]*?)<\/cellXfs>/) || [])[1] || "";
  const xfRe = /<xf\b([^>]*)(?:\/>|>([\s\S]*?)<\/xf>)/g;
  while ((m = xfRe.exec(cellXfsBlock)) !== null) {
    const attrs = parseXmlAttrs(m[1]);
    const body = m[2] || "";
    const style = {};
    const numFmtId = Number.parseInt(attrs.numFmtId || "0", 10);
    if (numFmts.has(numFmtId)) style.numberFormat = numFmts.get(numFmtId);
    const fontId = Number.parseInt(attrs.fontId || "0", 10);
    if (fonts[fontId]) Object.assign(style, fonts[fontId]);
    const fillId = Number.parseInt(attrs.fillId || "0", 10);
    if (fills[fillId]) Object.assign(style, fills[fillId]);
    const alignMatch = body.match(/<alignment\b([^>]*)\/?>/);
    if (alignMatch) {
      const aAttrs = parseXmlAttrs(alignMatch[1]);
      if (aAttrs.horizontal) style.align = aAttrs.horizontal;
      if (aAttrs.vertical) style.verticalAlign = aAttrs.vertical;
      if (aAttrs.wrapText === "1" || aAttrs.wrapText === "true") style.wrapText = true;
    }
    xfs.push(Object.keys(style).length > 0 ? style : null);
  }

  return (styleIdx) => {
    if (!Number.isInteger(styleIdx) || styleIdx <= 0 || styleIdx >= xfs.length) return null;
    return xfs[styleIdx] ? { ...xfs[styleIdx] } : null;
  };
}

function parseXlsxBufferToState(buffer) {
  const entries = readZipEntries(buffer);
  const { parts } = readOfficeManifest(entries, true);

  // Parse shared strings table if present
  const sharedStrings = [];
  if (entries.has("xl/sharedStrings.xml")) {
    // Each si occupies an index, even <si/>. Phonetic runs are annotations.
    readOfficeXml(entries, "xl/sharedStrings.xml", "sst", (name, _attrs, stack) => {
      if (name === "si" && stack.length === 1) sharedStrings.push("");
    }, (text, stack) => {
      if (stack[1] === "si" && stack.at(-1) === "t" &&
          (stack.length === 3 || (stack.length === 4 && stack[2] === "r"))) {
        sharedStrings[sharedStrings.length - 1] += text;
      }
    });
  }

  const resolveStyle = parseXlsxStylesXml(entries.get("xl/styles.xml")?.toString("utf8") || "");

  const sheets = [];
  for (const [index, { path: sheetPath, name }] of parts.entries()) {
    const sheetIdx = index + 1;
    const sheetName = name || `Sheet${sheetIdx}`;
    const cells = {};
    const charts = [];
    const objects = [];
    const columnWidths = {};
    const rowHeights = {};
    const mergedCells = [];
    let freeze = null;

    {
      const sheetRels = parseRelsXml(entries, sheetPath);
      const drawings = [];
      let sheetDataCount = 0;
      const sheetXml = readOfficeXml(entries, sheetPath, "worksheet", (name, attrs, stack) => {
        if (name === "sheetData" && stack.length === 1) sheetDataCount++;
        if (name === "drawing" && stack.length === 1) {
          drawings.push(resolveOfficePart(sheetPath, sheetRels, attrs["r:id"], "drawing"));
        }
      });

      if (sheetDataCount !== 1) {
        throw makeHostError(`Expected one sheetData in ${sheetPath}.`, "ERR_IMPORT_FAILED");
      }

      // Column widths
      const colRe = /<col\b([^>]*)\/?>/g;
      let cm;
      while ((cm = colRe.exec(sheetXml)) !== null) {
        const cAttrs = parseXmlAttrs(cm[1]);
        const minC = Number.parseInt(cAttrs.min, 10);
        const maxC = Number.parseInt(cAttrs.max || cAttrs.min, 10);
        const w = Number(cAttrs.width);
        if (Number.isInteger(minC) && minC >= 1 && Number.isFinite(w) && w > 0) {
          for (let ci = minC; ci <= Math.min(maxC, minC + 100); ci += 1) {
            columnWidths[colIndexToLetters(ci - 1)] = w;
          }
        }
      }

      // Freeze panes
      const paneMatch = sheetXml.match(/<pane\b([^>]*state="frozen"[^>]*)\/?>/);
      if (paneMatch) {
        const pAttrs = parseXmlAttrs(paneMatch[1]);
        const rows = Number.parseInt(pAttrs.ySplit || "0", 10) || 0;
        const cols = Number.parseInt(pAttrs.xSplit || "0", 10) || 0;
        if (rows > 0 || cols > 0) freeze = { rows, cols };
      }

      // Merged cells
      const mergeRe = /<mergeCell\b[^>]*ref="([^"]+)"[^>]*\/?>/g;
      let mm;
      while ((mm = mergeRe.exec(sheetXml)) !== null) {
        mergedCells.push(decodeXmlEntities(mm[1]));
      }

      // Row heights & cells
      const rowRe = /<row\b([^>]*?)(?:\/>|>([\s\S]*?)<\/row>)/g;
      let rm;
      while ((rm = rowRe.exec(sheetXml)) !== null) {
        const rAttrs = parseXmlAttrs(rm[1]);
        const rowNum = Number.parseInt(rAttrs.r, 10);
        const ht = Number(rAttrs.ht);
        if (Number.isInteger(rowNum) && Number.isFinite(ht) && ht > 0) {
          rowHeights[String(rowNum)] = ht;
        }
        const cellRe = /<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g;
        let cellMatch;
        while ((cellMatch = cellRe.exec(rm[2] ?? "")) !== null) {
          const cAttrs = parseXmlAttrs(cellMatch[1]);
          const ref = parseCellRef(cAttrs.r)?.canonical;
          if (!ref) continue;
          const body = cellMatch[2] || "";
          const tAttr = cAttrs.t || "";
          const styleIdx = cAttrs.s !== undefined ? Number.parseInt(cAttrs.s, 10) : 0;
          const style = resolveStyle(styleIdx);

          const fMatch = body.match(/<f(?:\s[^>]*)?>([\s\S]*?)<\/f>/);
          const rawFormula = fMatch ? decodeXmlEntities(fMatch[1]).trim() : "";
          const formula = rawFormula ? (rawFormula.startsWith("=") ? rawFormula : `=${rawFormula}`) : null;

          const vMatch = body.match(/<v(?:\s[^>]*)?>([\s\S]*?)<\/v>/);
          const rawV = vMatch ? decodeXmlEntities(vMatch[1]) : null;

          let value = null;
          let numericSourceText = null;
          let isError = false;
          if (tAttr === "s" && rawV !== null) {
            const sstIdx = Number(rawV.trim());
            if (!/^\d+$/.test(rawV.trim()) || sstIdx >= sharedStrings.length) {
              throw makeHostError(`Invalid shared string at ${sheetName}!${ref}.`, "ERR_IMPORT_FAILED");
            }
            value = sharedStrings[sstIdx];
          } else if (tAttr === "inlineStr") {
            const isBody = body.replace(/<rPh(?:\s[^>]*)?\/>|<rPh(?:\s[^>]*)?(?<!\/)>[\s\S]*?<\/rPh>/g, "");
            const isParts = [];
            const tRe = /<t(?:\s[^>]*)?(?<!\/)>([\s\S]*?)<\/t>/g;
            let tm;
            while ((tm = tRe.exec(isBody)) !== null) isParts.push(decodeXmlEntities(tm[1]));
            value = isParts.join("");
          } else if (tAttr === "b" && rawV !== null) {
            value = rawV === "1" || rawV.toLowerCase() === "true";
          } else if (tAttr === "str" || tAttr === "e") {
            value = rawV ?? "";
            if (!formula && tAttr === "e" && OOXML_ERROR_VALUES.has(value)) isError = true;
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
            cells[ref] = {
              ...(numericSourceText !== null && !formula ? { numericSourceText } : {}),
              ...(isError ? { isError: true } : {}),
              value: formula ? null : value,
              formula,
              computed: value,
              style,
            };
          }
        }
      }

      // Only import drawings referenced by this sheet.
      for (const drawingPath of drawings) {
        const drawingXml = readOfficeXml(entries, drawingPath, "xdr:wsDr");
        const drawingRels = parseRelsXml(entries, drawingPath);

        const rowsForDrawing = drawingRows(rowHeights);
        const anchorRe = /<xdr:(twoCellAnchor|oneCellAnchor|absoluteAnchor)\b[\s\S]*?<\/xdr:\1>/g;
        let am;
        let objIdx = 0;
        while ((am = anchorRe.exec(drawingXml)) !== null) {
          objIdx += 1;
          const anchor = am[0];
          const sourceAnchor = readDrawingAnchor(anchor, am[1], rowsForDrawing);
          const position = { ...sourceAnchor.position };

          const chartRefMatch = anchor.match(/<c:chart\b([^>]*)>/);
          if (chartRefMatch) {
            const parsedChart = readOfficeChart(entries, drawingPath, drawingRels, chartRefMatch[1], `chart-${sheetIdx}-${objIdx}`);
            charts.push({
              id: parsedChart.id,
              type: parsedChart.type,
              title: parsedChart.title,
              dataRange: "",
              series: parsedChart.series,
              position,
              sourceAnchor,
              options: {},
            });
            continue;
          }

          const picMatch = anchor.match(/<xdr:pic\b[\s\S]*?<\/xdr:pic>/);
          if (picMatch) {
            const blipAttrs = parseXmlAttrs((picMatch[0].match(/<a:blip\b([^>]*)\/?>/) || [])[1] || "");
            const cNvPrAttrs = parseXmlAttrs((picMatch[0].match(/<xdr:cNvPr\b([^>]*)\/?>/) || [])[1] || "");
            const src = readOfficeImage(entries, drawingPath, drawingRels, blipAttrs);
            objects.push({
              id: cNvPrAttrs.name || `img-${sheetIdx}-${objIdx}`,
              kind: "image",
              src,
              alt: cNvPrAttrs.descr || "",
              position,
              sourceAnchor,
            });
            continue;
          }

          const spMatch = anchor.match(/<xdr:sp\b[\s\S]*?<\/xdr:sp>/);
          if (spMatch) {
            const cNvPrAttrs = parseXmlAttrs((spMatch[0].match(/<xdr:cNvPr\b([^>]*)\/?>/) || [])[1] || "");
            const tParts = [];
            const tRe = /<a:t(?:\s[^>]*)?(?<!\/)>([\s\S]*?)<\/a:t>/g;
            let tm;
            while ((tm = tRe.exec(spMatch[0])) !== null) tParts.push(decodeXmlEntities(tm[1]));
            const text = tParts.join("");
            if (text.startsWith("[x] ") || text.startsWith("[ ] ") || text === "[x]" || text === "[ ]") {
              objects.push({
                id: cNvPrAttrs.name || `cb-${sheetIdx}-${objIdx}`,
                kind: "checkbox",
                checked: text.startsWith("[x]"),
                label: text.slice(3).trim(),
                linkedCell: null,
                position,
                sourceAnchor,
              });
            } else {
              objects.push({
                id: cNvPrAttrs.name || `tb-${sheetIdx}-${objIdx}`,
                kind: "textbox",
                text,
                position,
                sourceAnchor,
              });
            }
          }
        }
      }
    }

    sheets.push({
      id: `sheet-${sheetIdx}`,
      name: sheetName,
      cells,
      charts,
      objects,
      ...(Object.keys(columnWidths).length > 0 ? { columnWidths } : {}),
      ...(Object.keys(rowHeights).length > 0 ? { rowHeights } : {}),
      ...(mergedCells.length > 0 ? { mergedCells } : {}),
      ...(freeze ? { freeze } : {}),
    });
  }

  if (sheets.length === 0) {
    throw makeHostError("Invalid XLSX file: workbook contains no worksheets.", "ERR_IMPORT_FAILED");
  }
  const state = { sheets, activeSheetId: sheets[0].id };
  evaluateWorkbookFormulas(state);
  return state;
}

function mapOoxmlGeomToShape(prst) {
  const p = String(prst || "rect").trim().toLowerCase();
  if (p === "ellipse" || p === "oval") return "ellipse";
  if (p === "roundrect") return "rounded";
  if (p === "triangle") return "triangle";
  if (p === "diamond") return "diamond";
  if (p === "rightarrow") return "arrow";
  if (p.includes("callout")) return "callout";
  return "rect";
}

function parseDrawingBorderFromXml(spPrXml) {
  const lnMatch = (spPrXml || "").match(/<a:ln\b([^>]*)>([\s\S]*?)<\/a:ln>/);
  if (!lnMatch) return null;
  const lnAttrs = parseXmlAttrs(lnMatch[1]);
  const lnBody = lnMatch[2] || "";
  if (/<a:noFill\s*\/>/i.test(lnBody)) return null;
  const widthEmu = Number(lnAttrs.w || EMU_PER_PX);
  const width = Math.max(1, Math.round((widthEmu / EMU_PER_PX) * 10) / 10);
  const colorMatch = lnBody.match(/<a:srgbClr\b[^>]*val="([0-9A-Fa-f]{6})"/);
  const color = colorMatch ? `#${colorMatch[1]}` : "#000000";
  let style = "solid";
  if (lnAttrs.cmpd === "dbl") style = "double";
  else if (/<a:prstDash\b[^>]*val="(?:dash|lgDash|sysDash)"/i.test(lnBody)) style = "dashed";
  else if (/<a:prstDash\b[^>]*val="(?:dot|sysDot)"/i.test(lnBody)) style = "dotted";
  return { style, color, width };
}

function parsePptxBufferToState(buffer) {
  const entries = readZipEntries(buffer);
  const { xml: presXml, parts } = readOfficeManifest(entries, false);

  let aspectRatio = "16:9";
  let emuScale = 1 / EMU_PER_PX;
  const sldSzMatch = presXml.match(/<p:sldSz\b([^>]*)\/?>/);
  if (sldSzMatch) {
    const szAttrs = parseXmlAttrs(sldSzMatch[1]);
    const cx = Number(szAttrs.cx || 9144000);
    const cy = Number(szAttrs.cy || 5143500);
    const ratio = cx / Math.max(1, cy);
    if (Math.abs(ratio - 4 / 3) < 0.08 || szAttrs.type === "screen4x3") aspectRatio = "4:3";
    else if (Math.abs(ratio - 16 / 10) < 0.08 || szAttrs.type === "screen16x10") aspectRatio = "16:10";
    else aspectRatio = "16:9";
    // Standard 9144000 EMU maps 1:1 with EMU_PER_PX; scale larger widescreen decks cleanly into 800px stage
    if (cx > 9_600_000) {
      emuScale = 800 / cx;
    }
  }

  const slides = [];
  parts.forEach(({ path: slidePath }, idx) => {
    let contentCount = 0;
    let treeCount = 0;
    const slideXml = readOfficeXml(entries, slidePath, "p:sld", (name, _attrs, stack) => {
      if (name === "p:cSld" && stack.length === 1) contentCount++;
      if (name === "p:spTree" && stack.length === 2 && stack[1] === "p:cSld") treeCount++;
    });
    if (contentCount !== 1 || treeCount !== 1) {
      throw makeHostError(`Expected one p:cSld with one p:spTree in ${slidePath}.`, "ERR_IMPORT_FAILED");
    }
    const slideRels = parseRelsXml(entries, slidePath);

    // Background color / linear gradient
    let background = "#ffffff";
    const bgMatch = slideXml.match(/<p:bg\b[\s\S]*?<\/p:bg>/);
    if (bgMatch) {
      const solidMatch = bgMatch[0].match(/<a:solidFill>[\s\S]*?<a:srgbClr\b[^>]*val="([0-9A-Fa-f]{6})"/);
      const gradMatch = bgMatch[0].match(/<a:gradFill>([\s\S]*?)<\/a:gradFill>/);
      if (solidMatch) {
        background = `#${solidMatch[1].toLowerCase()}`;
      } else if (gradMatch) {
        const stops = [];
        const gsRe = /<a:gs\b[^>]*>[\s\S]*?<a:srgbClr\b[^>]*val="([0-9A-Fa-f]{6})"[\s\S]*?<\/a:gs>/g;
        let gm;
        while ((gm = gsRe.exec(gradMatch[1])) !== null) stops.push(`#${gm[1].toLowerCase()}`);
        const angMatch = gradMatch[1].match(/<a:lin\b[^>]*ang="(\d+)"/);
        const deg = angMatch ? Math.round(Number(angMatch[1]) / 60000) : 180;
        if (stops.length >= 2) {
          background = sanitizeCssBackground(`linear-gradient(${deg}deg, ${stops.join(", ")})`);
        }
      }
    }

    // Speaker notes
    let speakerNotes = "";
    for (const sRel of slideRels.values()) {
      if (!sRel.type.includes("/notesSlide")) continue;
      const notesPath = resolveZipRelativePath(slidePath, sRel.target);
      const notesXml = readOfficeXml(entries, notesPath, "p:notes");
      let notesSourceXml = notesXml;
      const bodySpRe = /<p:sp(?:\s[^>]*)?(?<!\/)>[\s\S]*?<\/p:sp>/g;
      let bsm;
      while ((bsm = bodySpRe.exec(notesXml)) !== null) {
        if (/<p:ph\b[^>]*\btype="body"/.test(bsm[0])) {
          const txMatch = bsm[0].match(/<p:txBody\b[\s\S]*?<\/p:txBody>/);
          if (txMatch) {
            notesSourceXml = txMatch[0];
            break;
          }
        }
      }
      const pTexts = [];
      const pRe = /<a:p(?:\s[^>]*)?\/>|<a:p(?:\s[^>]*)?(?<!\/)>[\s\S]*?<\/a:p>/g;
      let pm;
      while ((pm = pRe.exec(notesSourceXml)) !== null) {
        const runs = [];
        const tRe = /<a:t(?:\s[^>]*)?(?<!\/)>([\s\S]*?)<\/a:t>/g;
        let tm;
        while ((tm = tRe.exec(pm[0])) !== null) runs.push(decodeXmlEntities(tm[1]));
        pTexts.push(runs.join(""));
      }
      speakerNotes = pTexts.join("\n");
      break;
    }

    // Elements inside spTree in document order
    const elements = [];
    const spTreeMatch = slideXml.match(/<p:spTree\b[\s\S]*?<\/p:spTree>/);
    const spTreeXml = spTreeMatch ? spTreeMatch[0] : "";
    const elemRe = /<(p:sp|p:pic|p:graphicFrame)\b[\s\S]*?<\/\1>/g;
    let em;
    let elemSeq = 0;

    while ((em = elemRe.exec(spTreeXml)) !== null) {
      elemSeq += 1;
      const tag = em[1];
      const block = em[0];

      const xfrmMatch = block.match(/<(?:a|p):xfrm\b([^>]*)>([\s\S]*?)<\/(?:a|p):xfrm>/);
      const xfrmAttrs = parseXmlAttrs(xfrmMatch?.[1] || "");
      const xfrmBody = xfrmMatch?.[2] || "";
      const offAttrs = parseXmlAttrs((xfrmBody.match(/<a:off\b([^>]*)\/?>/) || [])[1] || "");
      const extAttrs = parseXmlAttrs((xfrmBody.match(/<a:ext\b([^>]*)\/?>/) || [])[1] || "");
      const x = Math.round((Number(offAttrs.x) || 0) * emuScale);
      const y = Math.round((Number(offAttrs.y) || 0) * emuScale);
      const width = Math.max(20, Math.round((Number(extAttrs.cx) || 320 * EMU_PER_PX) * emuScale));
      const height = Math.max(20, Math.round((Number(extAttrs.cy) || 120 * EMU_PER_PX) * emuScale));
      const rotation = xfrmAttrs.rot ? Math.round(Number(xfrmAttrs.rot) / 60000) : 0;

      const cNvPrAttrs = parseXmlAttrs((block.match(/<p:cNvPr\b([^>]*)\/?>/) || [])[1] || "");
      const elId = cNvPrAttrs.name || `el-${idx + 1}-${elemSeq}`;

      if (tag === "p:pic") {
        const blipAttrs = parseXmlAttrs((block.match(/<a:blip\b([^>]*)\/?>/) || [])[1] || "");
        const src = readOfficeImage(entries, slidePath, slideRels, blipAttrs);
        const srcRectMatch = block.match(/<a:srcRect\b([^>]*)\/?>/);
        let crop = null;
        if (srcRectMatch) {
          const cr = parseXmlAttrs(srcRectMatch[1]);
          crop = {
            left: Math.max(0, Math.min(1, (Number(cr.l) || 0) / 100000)),
            top: Math.max(0, Math.min(1, (Number(cr.t) || 0) / 100000)),
            right: Math.max(0, Math.min(1, (Number(cr.r) || 0) / 100000)),
            bottom: Math.max(0, Math.min(1, (Number(cr.b) || 0) / 100000)),
          };
        }
        const spPr = (block.match(/<p:spPr\b[\s\S]*?<\/p:spPr>/) || [])[0] || "";
        const border = parseDrawingBorderFromXml(spPr);
        elements.push({
          id: elId,
          kind: "image",
          x,
          y,
          width,
          height,
          ...(rotation ? { rotation } : {}),
          src,
          alt: cNvPrAttrs.descr || "",
          ...(crop ? { crop } : {}),
          ...(border ? { border } : {}),
        });
        continue;
      }

      if (tag === "p:graphicFrame") {
        const chartMatch = block.match(/<c:chart\b([^>]*)>/);
        if (chartMatch) {
          const parsedChart = readOfficeChart(entries, slidePath, slideRels, chartMatch[1], elId);
          elements.push({
            id: elId,
            kind: "chart",
            chartType: parsedChart.chartType,
            title: parsedChart.title || cNvPrAttrs.name || "",
            series: parsedChart.series,
            x,
            y,
            width,
            height,
            ...(rotation ? { rotation } : {}),
          });
        }
        continue;
      }

      // p:sp -> text or shape
      const spPr = (block.match(/<p:spPr\b[\s\S]*?<\/p:spPr>/) || [])[0] || "";
      const isTxBox = /<p:cNvSpPr\b[^>]*txBox="(?:1|true)"/i.test(block);
      const geomMatch = spPr.match(/<a:prstGeom\b[^>]*prst="([^"]+)"/);
      const geom = geomMatch ? geomMatch[1] : "rect";
      const spPrNoLn = spPr.replace(/<a:ln\b[\s\S]*?<\/a:ln>/g, "");
      const fillMatch = spPrNoLn.match(/<a:solidFill>[\s\S]*?<a:srgbClr\b[^>]*val="([0-9A-Fa-f]{6})"/);
      const fill = fillMatch ? `#${fillMatch[1].toLowerCase()}` : undefined;
      const border = parseDrawingBorderFromXml(spPr);

      const txBody = (block.match(/<p:txBody\b[\s\S]*?<\/p:txBody>/) || [])[0] || "";
      const paragraphs = [];
      let fontSize;
      let color;
      let bold;
      let italic;
      let underline;
      let align;
      let fontFamily;

      const pRe = /<a:p(?:\s[^>]*)?\/>|<a:p(?:\s[^>]*)?(?<!\/)>[\s\S]*?<\/a:p>/g;
      let pm;
      while ((pm = pRe.exec(txBody)) !== null) {
        const pBlock = pm[0];
        if (!align) {
          const pPrMatch = pBlock.match(/<a:pPr\b[^>]*algn="([^"]+)"/);
          if (pPrMatch) {
            const algnMap = { l: "left", ctr: "center", r: "right", just: "justify" };
            align = algnMap[pPrMatch[1]] || undefined;
          }
        }
        const rPrMatch = pBlock.match(/<a:rPr\b([^>]*)(?:\/>|>([\s\S]*?)<\/a:rPr>)/);
        if (rPrMatch) {
          const rAttrs = parseXmlAttrs(rPrMatch[1]);
          const rBody = rPrMatch[2] || "";
          if (fontSize === undefined && rAttrs.sz) {
            const pt = Number(rAttrs.sz) / 100;
            if (Number.isFinite(pt) && pt > 0) fontSize = pt;
          }
          if (bold === undefined && (rAttrs.b === "1" || rAttrs.b === "true")) bold = true;
          if (italic === undefined && (rAttrs.i === "1" || rAttrs.i === "true")) italic = true;
          if (underline === undefined && rAttrs.u && rAttrs.u !== "none") underline = true;
          if (!color) {
            const cMatch = rBody.match(/<a:srgbClr\b[^>]*val="([0-9A-Fa-f]{6})"/);
            if (cMatch) color = `#${cMatch[1].toLowerCase()}`;
          }
          if (!fontFamily) {
            const fMatch = rBody.match(/<a:latin\b[^>]*typeface="([^"]+)"/);
            if (fMatch) fontFamily = decodeXmlEntities(fMatch[1]);
          }
        }
        const runs = [];
        const tRe = /<a:t(?:\s[^>]*)?(?<!\/)>([\s\S]*?)<\/a:t>/g;
        let tm;
        while ((tm = tRe.exec(pBlock)) !== null) runs.push(decodeXmlEntities(tm[1]));
        paragraphs.push(runs.join(""));
      }
      const text = paragraphs.join("\n");
      const kind = isTxBox || (!fill && !border && geom === "rect" && text.length > 0) ? "text" : "shape";

      elements.push({
        id: elId,
        kind,
        x,
        y,
        width,
        height,
        ...(rotation ? { rotation } : {}),
        ...(kind === "shape" ? { shape: mapOoxmlGeomToShape(geom) } : {}),
        ...(fill ? { fill } : {}),
        ...(border ? { border } : {}),
        ...(text || kind === "text" ? { text } : {}),
        ...(fontSize ? { fontSize } : {}),
        ...(color ? { color } : {}),
        ...(bold ? { bold } : {}),
        ...(italic ? { italic } : {}),
        ...(underline ? { underline } : {}),
        ...(align ? { align } : {}),
        ...(fontFamily ? { fontFamily } : {}),
      });
    }

    slides.push({
      id: `slide-${idx + 1}`,
      background,
      elements,
      speakerNotes,
    });
  });

  if (slides.length === 0) {
    throw makeHostError("Invalid PPTX file: presentation contains no slides.", "ERR_IMPORT_FAILED");
  }
  return {
    slides,
    activeSlideId: slides[0].id,
    aspectRatio,
  };
}

function parseDelimitedRecords(content, delimiter = ",", layout = null) {
  if (typeof content !== "string") {
    throw makeHostError("Delimited content must be a string.", "ERR_IMPORT_FAILED");
  }
  const normalized = content.replace(/^\uFEFF/, "");
  if (!normalized) return [];
  const records = [];
  let row = [];
  let field = "";
  let inQuotes = false;
  let fieldStarted = false;
  let quoted = null;
  function finishRow(ending) {
    row.push(field);
    layout?.rows.push({ fields: row, quoted, ending });
    records.push(row);
    row = [];
    quoted = null;
    field = "";
    fieldStarted = false;
  }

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
  if (inQuotes) throw makeHostError("Unterminated quoted field.", "ERR_IMPORT_FAILED");
  if (fieldStarted || field.length > 0 || row.length > 0) {
    finishRow("");
  }
  while (records.length > 0 && records[records.length - 1].every((cell) => cell.length === 0)) {
    records.pop();
  }
  return records;
}

function assertDelimitedColumnLimit(maxCols) {
  if (maxCols > MAX_DELIMITED_COLS) {
    throw makeHostError(
      `Delimited import exceeds maximum supported column count (${maxCols} > ${MAX_DELIMITED_COLS}).`,
      "ERR_IMPORT_LIMIT_EXCEEDED",
    );
  }
}

function assertDelimitedCellLimit(cellCount) {
  if (cellCount > MAX_DELIMITED_CELLS) {
    throw makeHostError(
      `Delimited import exceeds maximum supported cell budget (${MAX_DELIMITED_CELLS} cells).`,
      "ERR_IMPORT_LIMIT_EXCEEDED",
    );
  }
}

function buildSpreadsheetStateFromDelimited(content, delimiter = ",", sheetName = "Sheet1", layout = null) {
  const records = parseDelimitedRecords(content, delimiter, layout);
  assertDelimitedColumnLimit(records.reduce((m, rec) => Math.max(m, rec.length), 0));
  const cells = {};
  let cellCount = 0;
  for (let r = 0; r < records.length; r += 1) {
    const row = records[r];
    for (let c = 0; c < row.length; c += 1) {
      const raw = row[c];
      if (raw === "") continue;
      cellCount += 1;
      assertDelimitedCellLimit(cellCount);
      const canonical = `${colIndexToLetters(c)}${r + 1}`;
      const trimmed = raw.trim();
      const isFormula = trimmed.startsWith("=");
      const asNum = !isFormula && trimmed !== "" && trimmed === raw ? parseDecimalNumberString(trimmed) : null;
      const isNumericLiteral = asNum !== null;
      const value = isFormula ? null : (isNumericLiteral ? asNum : raw);
      cells[canonical] = {
        ...(isNumericLiteral && String(asNum) !== trimmed ? { numericSourceText: trimmed } : {}),
        value,
        formula: isFormula ? trimmed : null,
        computed: isFormula ? null : value,
        style: r === 0 ? { bold: true } : null,
      };
    }
  }
  const state = {
    activeSheetId: "sheet-1",
    sheets: [{ id: "sheet-1", name: sheetName, cells, charts: [], objects: [] }],
  };
  evaluateWorkbookFormulas(state);
  return state;
}

function buildDelimitedExportBuffer(session, delimiter = ",", { sheetId, valuesOnly = false } = {}) {
  const wb = session.state;
  evaluateWorkbookFormulas(wb);
  const sheet = sheetId == null
    ? wb.sheets.find((s) => s.id === wb.activeSheetId) || wb.sheets[0]
    : wb.sheets.find((s) => s.id === sheetId);
  if (sheetId != null && !sheet) throw makeHostError("Target sheet not found.", "ERR_SHEET_NOT_FOUND");
  if (!sheet) return Buffer.from("", "utf8");
  // Keep physical record boundaries separate from newlines inside quoted cells.
  const layout = session.delimitedLayout?.sheetId === sheet.id ? session.delimitedLayout : null;
  const rows = layout?.rows ?? [];
  const defaultEnding = rows[0]?.ending || "\n";
  const finalEnding = rows.at(-1)?.ending ?? (layout ? "" : defaultEnding);
  let maxRow = rows.length;
  let maxWidth = 0;
  const widths = new Map();
  for (const key of Object.keys(sheet.cells || {})) {
    const parsed = parseCellRef(key);
    if (!parsed) continue;
    maxRow = Math.max(maxRow, parsed.row);
    maxWidth = Math.max(maxWidth, parsed.col + 1);
    widths.set(parsed.row, Math.max(widths.get(parsed.row) || 0, parsed.col + 1));
  }
  let widestRecord = 0;
  let cellCount = 0;
  const lines = [layout?.bom ? "\uFEFF" : ""];
  for (let r = 1; r <= maxRow; r += 1) {
    const row = rows[r - 1];
    const width = row ? Math.max(row.fields.length, widths.get(r) || 0) : maxWidth;
    widestRecord = Math.max(widestRecord, width);
    const cols = [];
    for (let c = 0; c < width; c += 1) {
      const ref = `${colIndexToLetters(c)}${r}`;
      const cell = sheet.cells[ref];
      // Export evaluated formulas, but keep their source expressions on save.
      const numericText = !cell?.formula
        ? getExactNumericSourceText(cell?.numericSourceText, cell?.value)
        : null;
      const computedText = cell?.formula
        ? getExactNumericSourceText(cell?.computedNumericText, cell?.computed)
        : numericText;
      const original = valuesOnly && cell?.formula ? undefined : row?.fields[c] ?? numericText;
      const raw = original ?? (!valuesOnly && cell?.formula ? cell.formula : computedText ?? String(cell?.computed ?? cell?.value ?? ""));
      // A save must reopen. The importer trims trailing empty records and counts
      // nonempty source fields, including formulas whose computed value is empty.
      if (!valuesOnly && raw !== "") {
        assertDelimitedColumnLimit(widestRecord);
        cellCount += 1;
        assertDelimitedCellLimit(cellCount);
      }
      const needsQuote = row?.quoted?.has(c) || raw.includes(delimiter) || raw.includes('"') || raw.includes("\n") || raw.includes("\r");
      cols.push(needsQuote ? `"${raw.replace(/"/g, '""')}"` : raw);
    }
    lines.push(cols.join(delimiter), r === maxRow ? finalEnding : row?.ending || defaultEnding);
  }
  return Buffer.from(lines.join(""), "utf8");
}

function inferSourceFormat(artifactType, sourceFormat, filePath, delimiter) {
  const explicit = typeof sourceFormat === "string" ? sourceFormat.trim().toLowerCase() : "";
  if (["xlsx", "pptx", "csv", "tsv"].includes(explicit)) return explicit;
  if (delimiter === "\t") return "tsv";
  const lower = typeof filePath === "string" ? filePath.trim().toLowerCase() : "";
  if (lower.endsWith(".tsv")) return "tsv";
  if (lower.endsWith(".csv")) return "csv";
  if (lower.endsWith(".xlsx") || lower.endsWith(".xlsm")) return "xlsx";
  if (lower.endsWith(".pptx")) return "pptx";
  return artifactType === "presentation" ? "pptx" : "xlsx";
}

function publishNewArtifactFile(stagedPath, resolvedPath) {
  try {
    // A hard link publishes the complete file only if the destination is absent.
    fs.linkSync(stagedPath, resolvedPath);
  } catch (err) {
    if (!["ENOSYS", "ENOTSUP", "EOPNOTSUPP", "EXDEV", "EPERM"].includes(err?.code)) throw err;
    // Some filesystems cannot link. Keep exclusive creation on those volumes.
    fs.copyFileSync(stagedPath, resolvedPath, fs.constants.COPYFILE_EXCL);
  }
}

function realpathIfPresent(filePath) {
  try {
    return fs.realpathSync.native(filePath);
  } catch (err) {
    if (err?.code === "ENOENT") return null;
    throw err;
  }
}

function resolveArtifactSavePath(filePath) {
  const existing = realpathIfPresent(filePath);
  if (existing !== null) return existing;
  // A dangling link still occupies the requested path.
  if (fs.lstatSync(filePath, { throwIfNoEntry: false })) return null;
  return path.join(fs.realpathSync.native(path.dirname(filePath)), path.basename(filePath));
}

function writeBufferAtomically(targetPath, buffer, { expectedHash, payloadHash, originalPath, sourceRealPath, force }) {
  const savingOriginal = !!originalPath && path.resolve(targetPath) === path.resolve(originalPath);
  const externalConflict = () => makeHostError(
    `File '${targetPath}' was modified externally since it was opened. Resolve conflict or export a copy.`,
    "ERR_EXTERNAL_CONFLICT",
    { filePath: targetPath },
  );
  let tmpPath;
  let removeTemp = false;
  try {
    const resolved = resolveArtifactSavePath(targetPath);
    if (resolved === null || (savingOriginal && sourceRealPath && sourceRealPath !== resolved)) {
      throw externalConflict();
    }
    const verifyBinding = () => {
      if (resolveArtifactSavePath(targetPath) !== resolved) throw externalConflict();
    };
    const statTarget = () => {
      const stat = fs.statSync(resolved, { throwIfNoEntry: false });
      if (stat && !stat.isFile()) throw new Error("Artifact path must identify a regular file.");
      return stat;
    };
    const verifyTarget = () => {
      verifyBinding();
      let diskHash;
      try {
        statTarget();
        diskHash = sha256Hex(fs.readFileSync(resolved));
      } catch (err) {
        if (err?.code !== "ENOENT") throw err;
        // Only a new copy may be absent when saving an imported file.
        if (!savingOriginal) return false;
        throw externalConflict();
      }
      if (diskHash !== expectedHash) throw externalConflict();
      return true;
    };
    // A writable directory alone allows rename to replace a read-only file.
    const targetStat = force || expectedHash !== null ? statTarget() : null;
    if (targetStat) {
      fs.accessSync(resolved, fs.constants.W_OK);
    }
    const unchanged = !force && expectedHash !== null && payloadHash === expectedHash;
    let createOnly = !force && expectedHash === null;
    // Like artifactDocuments.beginMaterialization, acknowledge matching bytes
    // without replacing the public file once its baseline has been verified.
    if (unchanged) {
      if (verifyTarget()) {
        verifyBinding();
        return resolved;
      }
      createOnly = true;
    }
    // Stage beside the public file so renaming it preserves any symbolic link.
    const base = path.basename(resolved);
    tmpPath = path.join(path.dirname(resolved), `.${base}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`);
    const mode = targetStat ? targetStat.mode & 0o7777 : undefined;
    try {
      fs.writeFileSync(tmpPath, buffer, { flag: "wx", mode });
      removeTemp = true;
    } catch (err) {
      // A failed write can leave a partial file, except when open found an existing entry.
      removeTemp = err?.code !== "EEXIST";
      throw err;
    }
    if (mode !== undefined && process.platform !== "win32") fs.chmodSync(tmpPath, mode);
    // Verify after staging, as in artifactDocuments.materialize.
    if (!force && expectedHash !== null && !unchanged) createOnly = !verifyTarget();
    verifyBinding();
    if (createOnly) {
      try {
        publishNewArtifactFile(tmpPath, resolved);
      } catch (err) {
        if (err?.code === "EEXIST") throw externalConflict();
        throw err;
      }
    } else {
      fs.renameSync(tmpPath, resolved);
      removeTemp = false;
    }
    return resolved;
  } catch (err) {
    if (err?.code === "ERR_EXTERNAL_CONFLICT") throw err;
    throw makeHostError(
      `Failed to save artifact to '${targetPath}': ${err instanceof Error ? err.message : String(err)}`,
      "ERR_SAVE_FAILED",
    );
  } finally {
    if (removeTemp) {
      try { fs.unlinkSync(tmpPath); } catch { /* ignore cleanup failure */ }
    }
  }
}

// ---------------------------------------------------------------------------
// ArtifactSessionHostLifecycle (Socket + 3-token Auth + Generation Guard)
// ---------------------------------------------------------------------------

function createArtifactSessionHost({
  socketPath = null,
  socketDir,
  platform = process.platform,
  maxOps = DEFAULT_MAX_OPS,
  maxBytes = DEFAULT_MAX_BYTES,
  logger = () => {},
} = {}) {
  const emitter = new EventEmitter();
  const sessions = new Map();
  const subscribersBySession = new Map();

  let generationSeq = 0;
  let currentGeneration = "";
  let tokens = { admin: "", mcp: "", viewer: "" };

  const rotateCredentials = () => {
    generationSeq += 1;
    currentGeneration = `gen-${generationSeq}-${crypto.randomBytes(6).toString("hex")}`;
    tokens = {
      admin: randomToken(),
      mcp: randomToken(),
      viewer: randomToken(),
    };
    return currentGeneration;
  };
  rotateCredentials();

  const resolveRole = (token) => {
    if (timingSafeTokenEquals(token, tokens.admin)) return "admin";
    if (timingSafeTokenEquals(token, tokens.mcp)) return "mcp";
    if (timingSafeTokenEquals(token, tokens.viewer)) return "viewer";
    return null;
  };

  const serializeSession = (session, { includeState = true } = {}) => ({
    sessionId: session.sessionId,
    artifactType: session.artifactType,
    title: session.title,
    filePath: session.filePath,
    revision: session.revision,
    lamportClock: session.lamportClock,
    dirty: session.dirty,
    paused: session.paused,
    pauseReason: session.pauseReason,
    syncState: session.syncState,
    lastSavedRevision: session.lastSavedRevision,
    limits: { ...session.limits },
    annotations: session.annotations.map((a) => ({ ...a })),
    createdAt: session.createdAt,
    updatedAt: session.updatedAt,
    ...(includeState ? { state: JSON.parse(JSON.stringify(session.state)) } : {}),
  });

  const emitSessionEvent = (sessionId, eventPayload) => {
    const envelope = {
      type: "event",
      sessionId,
      generation: currentGeneration,
      timestamp: Date.now(),
      ...eventPayload,
    };
    emitter.emit("sessionEvent", envelope);
    const subs = subscribersBySession.get(sessionId);
    if (!subs) return;
    const line = `${JSON.stringify(envelope)}\n`;
    for (const sock of Array.from(subs)) {
      if (sock.destroyed || !sock.writable) {
        subs.delete(sock);
        continue;
      }
      try { sock.write(line); } catch { subs.delete(sock); }
    }
  };

  const createSession = ({
    sessionId = null,
    artifactType,
    title = "",
    filePath = null,
    initialState = null,
    sourceBytesBase64 = null,
    sourceFormat = null,
    delimiter = null,
    sessionMaxOps = maxOps,
    sessionMaxBytes = maxBytes,
  } = {}) => {
    if (!SUPPORTED_ARTIFACT_TYPES.includes(artifactType)) {
      throw makeHostError(`Unsupported artifactType: ${String(artifactType || "")}`, "ERR_INVALID_ARTIFACT_TYPE");
    }
    const id = typeof sessionId === "string" && sessionId.trim()
      ? sessionId.trim().slice(0, 128)
      : `art-${crypto.randomUUID()}`;
    if (sessions.has(id)) {
      throw makeHostError(`Artifact session already exists: ${id}`, "ERR_SESSION_EXISTS");
    }
    const normalizedFilePath = typeof filePath === "string" && filePath.trim() ? filePath.trim() : null;
    let resolvedInitialState = initialState;
    let sourceFileHash = null;
    let sourceRealPath = null;
    let delimitedLayout = null;
    const resolveSourcePath = () => {
      const resolved = realpathIfPresent(normalizedFilePath);
      return resolved && fs.statSync(resolved, { throwIfNoEntry: false })?.isFile() ? resolved : null;
    };

    if (!resolvedInitialState) {
      const fmt = inferSourceFormat(artifactType, sourceFormat, normalizedFilePath, delimiter);
      let sourceBuf = null;
      if (typeof sourceBytesBase64 === "string") {
        sourceBuf = Buffer.from(sourceBytesBase64.trim(), "base64");
      }
      if (normalizedFilePath) {
        try {
          sourceRealPath = resolveSourcePath();
          if (sourceBuf === null && sourceRealPath) sourceBuf = fs.readFileSync(sourceRealPath);
        } catch (readErr) {
          throw makeHostError(
            `Unable to read existing file '${normalizedFilePath}': ${readErr instanceof Error ? readErr.message : String(readErr)}`,
            "ERR_IMPORT_FAILED",
          );
        }
      }
      // Only absent input creates a new document. Empty Office bytes must
      // reach the ZIP reader, even when the preview supplied an empty string.
      if (sourceBuf !== null) {
        sourceFileHash = sha256Hex(sourceBuf);
        if (artifactType === "spreadsheet") {
          if (fmt === "csv" || fmt === "tsv") {
            const sep = fmt === "tsv" || delimiter === "\t" ? "\t" : ",";
            const sheetTitle = normalizedFilePath
              ? path.basename(normalizedFilePath, path.extname(normalizedFilePath)).slice(0, 31) || "Sheet1"
              : "Sheet1";
            let content;
            try {
              content = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(sourceBuf);
            } catch {
              throw makeHostError("Delimited file is not valid UTF-8.", "ERR_IMPORT_FAILED");
            }
            delimitedLayout = { bom: content.startsWith("\uFEFF"), rows: [] };
            resolvedInitialState = buildSpreadsheetStateFromDelimited(content, sep, sheetTitle, delimitedLayout);
            delimitedLayout.sheetId = resolvedInitialState.activeSheetId;
          } else {
            resolvedInitialState = parseXlsxBufferToState(sourceBuf);
          }
        } else if (artifactType === "presentation") {
          resolvedInitialState = parsePptxBufferToState(sourceBuf);
        }
      }
    } else if (normalizedFilePath) {
      try {
        sourceRealPath = resolveSourcePath();
        if (sourceRealPath) sourceFileHash = sha256Hex(fs.readFileSync(sourceRealPath));
      } catch {
        // Ignore hash capture errors when caller supplies explicit initialState
      }
    }

    const state = createInitialDocumentState(artifactType, resolvedInitialState);
    const estimatedBytes = Buffer.byteLength(JSON.stringify(state), "utf8");
    const now = Date.now();
    const session = {
      sessionId: id,
      artifactType,
      title: typeof title === "string" && title.trim() ? title.trim().slice(0, 200) : `Untitled ${artifactType}`,
      filePath: normalizedFilePath,
      sourceFileHash,
      sourceRealPath,
      delimitedLayout,
      state,
      revision: 1,
      lamportClock: 1,
      dirty: false,
      paused: false,
      pauseReason: null,
      syncState: "synced",
      lastSavedRevision: 1,
      limits: {
        maxOps: Math.max(1, Math.floor(Number(sessionMaxOps) || maxOps)),
        maxBytes: Math.max(1024, Math.floor(Number(sessionMaxBytes) || maxBytes)),
        opCount: 0,
        estimatedBytes,
      },
      annotations: [],
      history: [],
      createdAt: now,
      updatedAt: now,
    };
    sessions.set(id, session);
    const snapshot = serializeSession(session);
    emitSessionEvent(id, { event: "session.created", revision: session.revision, snapshot });
    return snapshot;
  };

  const requireSession = (sessionId) => {
    const id = typeof sessionId === "string" ? sessionId.trim() : "";
    const session = sessions.get(id);
    if (!session) throw makeHostError(`Artifact session not found: ${id}`, "ERR_SESSION_NOT_FOUND");
    return session;
  };

  const applyOps = ({ sessionId, ops, actorId = "anonymous", baseLamport = null } = {}) => {
    const session = requireSession(sessionId);
    if (session.paused) {
      throw makeHostError(
        session.pauseReason || "Editing is paused because session write limits were exceeded.",
        "ERR_WRITE_LIMIT_EXCEEDED",
      );
    }
    if (!Array.isArray(ops) || ops.length === 0) {
      throw makeHostError("applyOps requires a non-empty ops array.", "ERR_INVALID_OP");
    }
    if (session.limits.opCount + ops.length > session.limits.maxOps) {
      session.paused = true;
      session.pauseReason = `Session exceeded maximum operation budget (${session.limits.maxOps}).`;
      session.syncState = "paused";
      emitSessionEvent(session.sessionId, { event: "session.paused", reason: session.pauseReason, revision: session.revision });
      throw makeHostError(session.pauseReason, "ERR_WRITE_LIMIT_EXCEEDED");
    }

    // W10DW8-01: Snapshot state & limits before mutating so any validation or byte-budget failure rolls back atomically.
    const rollbackSnapshot = {
      state: JSON.parse(JSON.stringify(session.state)),
      annotations: JSON.parse(JSON.stringify(session.annotations)),
      lamportClock: session.lamportClock,
      limits: { ...session.limits },
    };
    const restoreSnapshot = () => {
      session.state = rollbackSnapshot.state;
      session.annotations = rollbackSnapshot.annotations;
      session.lamportClock = rollbackSnapshot.lamportClock;
      session.limits = rollbackSnapshot.limits;
    };

    const appliedResults = [];
    try {
      for (const op of ops) {
        if (!op || typeof op !== "object" || typeof op.type !== "string") {
          throw makeHostError("Each CRDT operation must be an object with a string type.", "ERR_INVALID_OP");
        }
        const incomingClock = Number.isInteger(op.clock)
          ? op.clock
          : (Number.isInteger(baseLamport) ? baseLamport : session.lamportClock + 1);
        session.lamportClock = Math.max(session.lamportClock, incomingClock) + 1;
        const effectiveClock = Number.isInteger(op.clock) ? op.clock : session.lamportClock;
        const effectiveActor = typeof op.actorId === "string" && op.actorId.trim() ? op.actorId.trim() : String(actorId || "anonymous");

        const sharedRes = applySharedAnnotationOp(session, op, effectiveClock, effectiveActor);
        let res;
        if (sharedRes !== null) {
          res = sharedRes;
        } else if (session.artifactType === "spreadsheet") {
          res = applySpreadsheetOp(session, op, effectiveClock, effectiveActor);
        } else if (session.artifactType === "presentation") {
          res = applyPresentationOp(session, op, effectiveClock, effectiveActor);
        } else {
          if (op.type === "block.upsert") {
            const id = typeof op.id === "string" && op.id.trim() ? op.id.trim() : `blk-${crypto.randomBytes(4).toString("hex")}`;
            const idx = session.state.blocks.findIndex((b) => b.id === id);
            const existing = idx >= 0 ? session.state.blocks[idx] : null;
            if (existing && !compareClock(effectiveClock, effectiveActor, existing._clock || 0, existing._actor || "")) {
              res = { applied: false, reason: "lww_stale" };
            } else {
              const nextBlock = { id, text: String(op.text ?? ""), kind: String(op.kind || "paragraph"), _clock: effectiveClock, _actor: effectiveActor };
              if (idx >= 0) session.state.blocks[idx] = nextBlock;
              else session.state.blocks.push(nextBlock);
              res = { applied: true, blockId: id };
            }
          } else {
            throw makeHostError(`Unsupported document op: ${op.type}`, "ERR_INVALID_OP");
          }
        }
        appliedResults.push({ opType: op.type, clock: effectiveClock, actorId: effectiveActor, ...res });
      }
    } catch (opErr) {
      restoreSnapshot();
      throw opErr;
    }

    const estimatedBytes = Buffer.byteLength(JSON.stringify(session.state), "utf8");
    if (estimatedBytes > session.limits.maxBytes) {
      restoreSnapshot();
      session.paused = true;
      session.pauseReason = `Session exceeded maximum byte budget (${session.limits.maxBytes} bytes).`;
      session.syncState = "paused";
      emitSessionEvent(session.sessionId, { event: "session.paused", reason: session.pauseReason, revision: session.revision });
      throw makeHostError(session.pauseReason, "ERR_WRITE_LIMIT_EXCEEDED");
    }
    // Invalidate source text only once the entire batch has passed rollback checks.
    for (const result of appliedResults) {
      const layout = session.delimitedLayout;
      if (!layout) break;
      if (!result.applied || result.sheetId !== layout.sheetId) continue;
      if (result.opType === "sheet.delete") session.delimitedLayout = null;
      if (result.opType === "cell.set" || result.opType === "cell.clear") {
        const { row, col } = parseCellRef(result.cell);
        const record = layout.rows[row - 1];
        if (record && col < record.fields.length) {
          record.fields[col] = undefined;
          record.quoted?.delete(col);
        }
      }
    }
    session.limits.opCount += ops.length;
    session.limits.estimatedBytes = estimatedBytes;

    session.revision += 1;
    session.dirty = true;
    session.syncState = "dirty";
    session.updatedAt = Date.now();
    const patchRecord = {
      revision: session.revision,
      lamportClock: session.lamportClock,
      actorId,
      ops,
      results: appliedResults,
      timestamp: session.updatedAt,
    };
    session.history.push(patchRecord);
    if (session.history.length > DEFAULT_HISTORY_LIMIT) {
      session.history.splice(0, session.history.length - DEFAULT_HISTORY_LIMIT);
    }

    const snapshot = serializeSession(session);
    emitSessionEvent(session.sessionId, {
      event: "session.patched",
      revision: session.revision,
      lamportClock: session.lamportClock,
      dirty: session.dirty,
      patch: patchRecord,
    });
    return {
      sessionId: session.sessionId,
      revision: session.revision,
      lamportClock: session.lamportClock,
      dirty: session.dirty,
      results: appliedResults,
      snapshot,
    };
  };

  const exportSession = ({ sessionId, format = null, sheetId } = {}) => {
    const session = requireSession(sessionId);
    const chosen = typeof format === "string" && format.trim()
      ? format.trim().toLowerCase()
      : (session.artifactType === "spreadsheet" ? "xlsx" : (session.artifactType === "presentation" ? "pptx" : "json"));

    if (chosen === "json") {
      const jsonText = `${JSON.stringify(serializeSession(session), null, 2)}\n`;
      const buf = Buffer.from(jsonText, "utf8");
      return {
        sessionId: session.sessionId,
        artifactType: session.artifactType,
        format: "json",
        mimeType: "application/json",
        revision: session.revision,
        sizeBytes: buf.length,
        dataBase64: buf.toString("base64"),
      };
    }
    if ((chosen === "csv" || chosen === "tsv") && session.artifactType === "spreadsheet") {
      const tsv = chosen === "tsv";
      const buf = buildDelimitedExportBuffer(session, tsv ? "\t" : ",", { sheetId, valuesOnly: true });
      return {
        sessionId: session.sessionId,
        artifactType: session.artifactType,
        format: chosen,
        mimeType: tsv ? "text/tab-separated-values;charset=utf-8" : "text/csv;charset=utf-8",
        revision: session.revision,
        sizeBytes: buf.length,
        dataBase64: buf.toString("base64"),
      };
    }
    if (chosen === "xlsx" && session.artifactType === "spreadsheet") {
      const buf = buildXlsxExportBuffer(session);
      return {
        sessionId: session.sessionId,
        artifactType: session.artifactType,
        format: "xlsx",
        mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        revision: session.revision,
        sizeBytes: buf.length,
        dataBase64: buf.toString("base64"),
      };
    }
    if (chosen === "pptx" && session.artifactType === "presentation") {
      const buf = buildPptxExportBuffer(session);
      return {
        sessionId: session.sessionId,
        artifactType: session.artifactType,
        format: "pptx",
        mimeType: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
        revision: session.revision,
        sizeBytes: buf.length,
        dataBase64: buf.toString("base64"),
      };
    }
    if (chosen === "html" && session.artifactType === "presentation") {
      const html = buildPresentationHtmlExport(session);
      const buf = Buffer.from(html, "utf8");
      return {
        sessionId: session.sessionId,
        artifactType: session.artifactType,
        format: "html",
        mimeType: "text/html",
        revision: session.revision,
        sizeBytes: buf.length,
        dataBase64: buf.toString("base64"),
      };
    }
    throw makeHostError(`Unsupported export format '${chosen}' for ${session.artifactType}.`, "ERR_UNSUPPORTED_FORMAT");
  };

  const markSaved = ({ sessionId, filePath = null, force = false, expectedRevision } = {}) => {
    const session = requireSession(sessionId);
    if (expectedRevision !== undefined && session.revision !== expectedRevision) {
      throw makeHostError("Document changed during save. Save again to include newer edits.", "ERR_REVISION_CONFLICT");
    }
    const targetPath = typeof filePath === "string" && filePath.trim() ? filePath.trim() : session.filePath;
    if (targetPath) {
      const lower = targetPath.toLowerCase();
      let payloadBuffer;
      if (session.artifactType === "spreadsheet") {
        // markSaved acknowledges every sheet. Individual exports remain available.
        if ((lower.endsWith(".csv") || lower.endsWith(".tsv")) && session.state.sheets.length > 1) {
          throw makeHostError("CSV and TSV can only store one sheet. Export as XLSX to keep all sheets.", "ERR_UNSUPPORTED_FORMAT");
        }
        if (lower.endsWith(".tsv")) payloadBuffer = buildDelimitedExportBuffer(session, "\t");
        else if (lower.endsWith(".csv")) payloadBuffer = buildDelimitedExportBuffer(session, ",");
        else payloadBuffer = buildXlsxExportBuffer(session);
      } else if (session.artifactType === "presentation") {
        if (lower.endsWith(".html") || lower.endsWith(".htm")) {
          payloadBuffer = Buffer.from(buildPresentationHtmlExport(session), "utf8");
        } else {
          payloadBuffer = buildPptxExportBuffer(session);
        }
      } else {
        payloadBuffer = Buffer.from(`${JSON.stringify(serializeSession(session), null, 2)}\n`, "utf8");
      }
      const payloadHash = sha256Hex(payloadBuffer);
      session.sourceRealPath = writeBufferAtomically(targetPath, payloadBuffer, {
        expectedHash: session.sourceFileHash, payloadHash, originalPath: session.filePath,
        sourceRealPath: session.sourceRealPath, force,
      });
      session.filePath = targetPath;
      session.sourceFileHash = payloadHash;
    }
    session.dirty = false;
    session.lastSavedRevision = session.revision;
    if (!session.paused) session.syncState = "synced";
    session.updatedAt = Date.now();
    emitSessionEvent(session.sessionId, { event: "session.saved", revision: session.revision, dirty: false });
    return serializeSession(session, { includeState: false });
  };

  const retrySync = ({ sessionId } = {}) => {
    const session = requireSession(sessionId);
    if (!session.paused) {
      session.syncState = session.dirty ? "dirty" : "synced";
    }
    const snapshot = serializeSession(session);
    emitSessionEvent(session.sessionId, { event: "session.resynced", revision: session.revision, snapshot });
    return snapshot;
  };

  const destroySession = ({ sessionId } = {}) => {
    const session = requireSession(sessionId);
    sessions.delete(session.sessionId);
    emitSessionEvent(session.sessionId, { event: "session.destroyed", revision: session.revision });
    subscribersBySession.delete(session.sessionId);
    return { destroyed: true, sessionId: session.sessionId };
  };

  const handleRpcRequest = (request, clientSocket = null) => {
    if (!request || typeof request !== "object") {
      throw makeHostError("Invalid JSON-RPC request.", "ERR_INVALID_REQUEST");
    }
    const role = resolveRole(request.token);
    if (!role) {
      throw makeHostError("Missing or invalid artifact session token.", "ERR_UNAUTHORIZED");
    }
    if (request.generation !== undefined && request.generation !== null && request.generation !== currentGeneration) {
      throw makeHostError(
        `Stale runtime generation: expected ${currentGeneration}, received ${String(request.generation)}`,
        "ERR_STALE_RUNTIME_GENERATION",
        { currentGeneration },
      );
    }
    const method = String(request.method || "");
    if (ADMIN_ONLY_METHODS.has(method)) {
      if (role !== "admin") {
        throw makeHostError(`Method '${method}' requires admin token (caller role: ${role}).`, "ERR_FORBIDDEN");
      }
    } else if (!SHARED_READ_WRITE_METHODS.has(method)) {
      throw makeHostError(`Unknown artifact session method: ${method}`, "ERR_METHOD_NOT_FOUND");
    }

    const params = request.params && typeof request.params === "object" ? request.params : {};
    switch (method) {
      case "host.ping":
        return { ok: true, role, generation: currentGeneration, sessionCount: sessions.size };
      case "host.stats":
        return {
          generation: currentGeneration,
          socketPath: endpoint.path,
          sessionCount: sessions.size,
          connectedClients: endpoint.connectionCount,
        };
      case "host.rotateGeneration": {
        const nextGen = rotateCredentials();
        return { generation: nextGen };
      }
      case "host.shutdown":
        setImmediate(() => { void dispose(); });
        return { shuttingDown: true };
      case "session.create":
        return createSession(params);
      case "session.destroy":
        return destroySession(params);
      case "session.get":
        return serializeSession(requireSession(params.sessionId));
      case "session.list":
        return Array.from(sessions.values(), (s) => serializeSession(s, { includeState: false }));
      case "session.applyOps":
        return applyOps({ ...params, actorId: params.actorId || `${role}:client` });
      case "session.export":
        return exportSession(params);
      case "session.markSaved":
        return markSaved(params);
      case "session.retrySync":
        return retrySync(params);
      case "session.subscribe": {
        const session = requireSession(params.sessionId);
        if (clientSocket) {
          let subs = subscribersBySession.get(session.sessionId);
          if (!subs) {
            subs = new Set();
            subscribersBySession.set(session.sessionId, subs);
          }
          subs.add(clientSocket);
        }
        return { subscribed: true, sessionId: session.sessionId, revision: session.revision };
      }
      case "session.unsubscribe": {
        const id = typeof params.sessionId === "string" ? params.sessionId.trim() : "";
        if (clientSocket && subscribersBySession.has(id)) {
          subscribersBySession.get(id).delete(clientSocket);
        }
        return { unsubscribed: true, sessionId: id };
      }
      default:
        throw makeHostError(`Unhandled method: ${method}`, "ERR_METHOD_NOT_FOUND");
    }
  };

  const endpoint = createLocalIpcServer({
    platform,
    socketDir,
    socketPath,
    unixPrefix: "mc-art",
    pipeName: "artifact",
    onListening(address) {
      logger(`[artifact-session-host] listening on ${address} (${currentGeneration})`);
    },
    onConnection(socket) {
      let buffer = Buffer.alloc(0);
      const cleanupSocket = () => {
        for (const subs of subscribersBySession.values()) subs.delete(socket);
      };
      socket.on("close", cleanupSocket);
      socket.on("error", cleanupSocket);
      socket.on("data", (chunk) => {
        buffer = Buffer.concat([buffer, chunk]);
        if (buffer.length > MAX_FRAME_BYTES) {
          socket.write(`${JSON.stringify({ id: null, ok: false, error: { code: "ERR_FRAME_TOO_LARGE", message: "Message frame exceeded 8 MiB limit." } })}\n`);
          socket.destroy();
          return;
        }
        let newlineIdx = buffer.indexOf(0x0a);
        while (newlineIdx !== -1) {
          const rawLine = buffer.subarray(0, newlineIdx).toString("utf8").trim();
          buffer = buffer.subarray(newlineIdx + 1);
          if (rawLine) {
            let reqId = null;
            try {
              const parsed = JSON.parse(rawLine);
              reqId = parsed?.id ?? null;
              const result = handleRpcRequest(parsed, socket);
              socket.write(`${JSON.stringify({ id: reqId, ok: true, result })}\n`);
            } catch (err) {
              socket.write(`${JSON.stringify({
                id: reqId,
                ok: false,
                error: {
                  code: err?.code || "ERR_INTERNAL",
                  message: err instanceof Error ? err.message : String(err),
                  ...(err?.details ? { details: err.details } : {}),
                },
              })}\n`);
            }
          }
          newlineIdx = buffer.indexOf(0x0a);
        }
      });
    },
  });

  const start = async () => {
    await endpoint.start();
    return getConnectionInfo();
  };

  const getConnectionInfo = () => ({
    running: Boolean(endpoint.path),
    socketPath: endpoint.path,
    generation: currentGeneration,
    tokens: { ...tokens },
  });

  const getViewerBootstrap = () => ({
    running: Boolean(endpoint.path),
    socketPath: endpoint.path,
    generation: currentGeneration,
    viewerToken: tokens.viewer,
  });

  const getBackendEnv = () => (endpoint.path ? {
    MINICODE_ARTIFACT_SESSION_SOCKET: endpoint.path,
    MINICODE_ARTIFACT_SESSION_MCP_TOKEN: tokens.mcp,
    MINICODE_ARTIFACT_SESSION_GENERATION: currentGeneration,
  } : {});

  const dispose = async () => {
    subscribersBySession.clear();
    sessions.clear();
    await endpoint.dispose();
  };

  return {
    start,
    dispose,
    getConnectionInfo,
    getViewerBootstrap,
    getBackendEnv,
    rotateGeneration: rotateCredentials,
    createSession,
    getSession: (sessionId) => serializeSession(requireSession(sessionId)),
    listSessions: () => Array.from(sessions.values(), (s) => serializeSession(s, { includeState: false })),
    applyOps,
    exportSession,
    markSaved,
    retrySync,
    destroySession,
    handleRpcRequest,
    onEvent: (listener) => {
      emitter.on("sessionEvent", listener);
      return () => emitter.removeListener("sessionEvent", listener);
    },
  };
}

// Lightweight client helper for tests & local desktop bridges
function sendArtifactSessionRpc({ socketPath, token, generation, method, params = {}, timeoutMs = 5_000 }) {
  return new Promise((resolve, reject) => {
    const id = crypto.randomUUID();
    const socket = net.createConnection(socketPath);
    let buffer = "";
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      socket.destroy();
      reject(makeHostError(`Artifact session RPC '${method}' timed out after ${timeoutMs}ms`, "ERR_TIMEOUT"));
    }, timeoutMs);
    timer.unref?.();

    const finish = (err, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.end();
      if (err) reject(err);
      else resolve(value);
    };

    socket.once("error", (err) => finish(err));
    socket.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      const idx = buffer.indexOf("\n");
      if (idx === -1) return;
      const line = buffer.slice(0, idx).trim();
      try {
        const msg = JSON.parse(line);
        if (msg.ok) finish(null, msg.result);
        else finish(makeHostError(msg.error?.message || "RPC error", msg.error?.code || "ERR_RPC", msg.error?.details || null));
      } catch (err) {
        finish(err);
      }
    });
    socket.once("connect", () => {
      socket.write(`${JSON.stringify({ id, token, generation, method, params })}\n`);
    });
  });
}

module.exports = {
  createArtifactSessionHost,
  sendArtifactSessionRpc,
  evaluateWorkbookFormulas,
  sanitizeCssBackground,
  parseXlsxBufferToState,
  parsePptxBufferToState,
  parseDelimitedRecords,
  buildSpreadsheetStateFromDelimited,
  SUPPORTED_ARTIFACT_TYPES,
  SUPPORTED_CHART_TYPES,
  DEFAULT_MAX_OPS,
  DEFAULT_MAX_BYTES,
  MAX_FORMULA_DEPTH,
};
