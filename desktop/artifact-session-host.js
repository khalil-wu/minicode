"use strict";

const crypto = require("node:crypto");
const { EventEmitter } = require("node:events");
const fs = require("node:fs");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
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
  if (col < 0 || !Number.isInteger(row) || row <= 0) return null;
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
      while (end < src.length && ((src[end] >= "0" && src[end] <= "9") || src[end] === ".")) end += 1;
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
      if (op === "/") left = right === 0 ? Number.NaN : left / right;
      else left *= right;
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
      if (ch === quoteChar) inQuote = false;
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
  if (current.trim() !== "") args.push(current.trim());
  return args;
}

function evaluateWorkbookFormulas(workbook) {
  const sheetByName = new Map();
  for (const sheet of workbook.sheets) {
    sheetByName.set(sheet.name.toLowerCase(), sheet);
    sheetByName.set(sheet.id, sheet);
  }
  const cache = new Map();
  const visiting = new Set();

  const resolveSheetAndRef = (rawToken, currentSheet) => {
    const trimmed = rawToken.trim();
    const bangIndex = trimmed.indexOf("!");
    if (bangIndex > 0) {
      const sheetName = trimmed.slice(0, bangIndex).replace(/^'|'$/g, "").trim();
      const refPart = trimmed.slice(bangIndex + 1).trim();
      const targetSheet = sheetByName.get(sheetName.toLowerCase()) || null;
      return { sheet: targetSheet, ref: refPart };
    }
    return { sheet: currentSheet, ref: trimmed };
  };

  const FORMULA_ERRORS = new Set(["#CYCLE!", "#REF!", "#LIMIT!", "#VALUE!", "#ERROR!"]);
  const isFormulaError = (val) => typeof val === "string" && FORMULA_ERRORS.has(val);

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
      return cell.value ?? null;
    }
    visiting.add(cacheKey);
    try {
      const computed = evaluateFormulaString(cell.formula.trim().slice(1), sheet, depth + 1);
      cell.computed = computed;
      cache.set(cacheKey, computed);
      return computed;
    } catch (error) {
      const safeErr = error?.code === "ERR_FORMULA_RANGE_TOO_LARGE" ? "#LIMIT!" : "#ERROR!";
      cell.computed = safeErr;
      cache.set(cacheKey, safeErr);
      return safeErr;
    } finally {
      visiting.delete(cacheKey);
    }
  };

  const collectNumericArgs = (argList, sheet, depth) => {
    const nums = [];
    for (const arg of argList) {
      const trimmed = arg.trim();
      if (!trimmed) continue;
      if (trimmed.includes(":")) {
        const { sheet: rangeSheet, ref: rangeExpr } = resolveSheetAndRef(trimmed, sheet);
        if (!rangeSheet) return { error: "#REF!" };
        const [startRef, endRef] = rangeExpr.split(":");
        let expanded;
        try {
          expanded = expandCellRange(startRef, endRef);
        } catch (err) {
          return { error: err?.code === "ERR_FORMULA_RANGE_TOO_LARGE" ? "#LIMIT!" : "#REF!" };
        }
        for (const ref of expanded) {
          const val = evaluateCell(rangeSheet, ref, depth + 1);
          if (isFormulaError(val)) return { error: val };
          if (typeof val === "number" && Number.isFinite(val)) nums.push(val);
          else if (typeof val === "string" && val.trim() !== "" && Number.isFinite(Number(val))) nums.push(Number(val));
        }
      } else {
        const val = evaluateFormulaString(trimmed, sheet, depth + 1);
        if (isFormulaError(val)) return { error: val };
        if (typeof val === "number" && Number.isFinite(val)) nums.push(val);
        else if (typeof val === "string" && val.trim() !== "" && Number.isFinite(Number(val))) nums.push(Number(val));
      }
    }
    return { nums };
  };

  const evaluateCondition = (condExpr, sheet, depth) => {
    if (depth > MAX_FORMULA_DEPTH) return "#ERROR!";
    const match = condExpr.match(/^(.+?)(>=|<=|<>|!=|=|>|<)(.+)$/);
    if (!match) {
      const val = evaluateFormulaString(condExpr, sheet, depth + 1);
      return isFormulaError(val) ? val : Boolean(val);
    }
    const left = evaluateFormulaString(match[1].trim(), sheet, depth + 1);
    const right = evaluateFormulaString(match[3].trim(), sheet, depth + 1);
    if (isFormulaError(left)) return left;
    if (isFormulaError(right)) return right;
    const op = match[2];
    if (op === "=") return left == right; // eslint-disable-line eqeqeq
    if (op === "<>" || op === "!=") return left != right; // eslint-disable-line eqeqeq
    const ln = Number(left);
    const rn = Number(right);
    if (op === ">") return ln > rn;
    if (op === ">=") return ln >= rn;
    if (op === "<") return ln < rn;
    if (op === "<=") return ln <= rn;
    return false;
  };

  const invokeBuiltinFunction = (fnName, rawArgs, sheet, depth) => {
    const args = splitTopLevelArgs(rawArgs);
    if (fnName === "IF" && args.length >= 2) {
      const cond = evaluateCondition(args[0], sheet, depth + 1);
      if (isFormulaError(cond)) return cond;
      return cond
        ? evaluateFormulaString(args[1], sheet, depth + 1)
        : (args[2] !== undefined ? evaluateFormulaString(args[2], sheet, depth + 1) : false);
    }
    if (["SUM", "AVERAGE", "AVG", "MIN", "MAX", "COUNT"].includes(fnName)) {
      const { nums, error } = collectNumericArgs(args, sheet, depth + 1);
      if (error) return error;
      if (fnName === "COUNT") return nums.length;
      if (nums.length === 0) return 0;
      if (fnName === "SUM") return nums.reduce((a, b) => a + b, 0);
      if (fnName === "AVERAGE" || fnName === "AVG") return nums.reduce((a, b) => a + b, 0) / nums.length;
      if (fnName === "MIN") return Math.min(...nums);
      if (fnName === "MAX") return Math.max(...nums);
    }
    return "#ERROR!";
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
        if (ch === quoteChar) inQuote = false;
        i += 1;
        continue;
      }
      if (ch === '"' || ch === "'") {
        inQuote = true;
        quoteChar = ch;
        i += 1;
        continue;
      }
      if (/[A-Za-z_]/.test(ch)) {
        const start = i;
        let endName = i + 1;
        while (endName < expr.length && /[A-Za-z0-9_]/.test(expr[endName])) endName += 1;
        if (expr[endName] === "(") {
          let pDepth = 1;
          let j = endName + 1;
          let q = false;
          let qc = "";
          while (j < expr.length && pDepth > 0) {
            const c = expr[j];
            if (q) {
              if (c === qc) q = false;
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

  const evaluateFormulaString = (rawExpr, sheet, depth = 0) => {
    if (depth > MAX_FORMULA_DEPTH) return "#ERROR!";
    const expr = String(rawExpr || "").trim();
    if (!expr) return "";
    if (expr.length > MAX_FORMULA_LENGTH) return "#ERROR!";
    if ((expr.startsWith('"') && expr.endsWith('"')) || (expr.startsWith("'") && expr.endsWith("'"))) {
      return expr.slice(1, -1);
    }
    if (/^[+-]?\d+(?:\.\d+)?$/.test(expr)) return Number(expr);

    // Balanced function call resolution (handles both single calls and compound expressions)
    const calls = findTopLevelFunctionCalls(expr);
    if (calls.length === 1 && calls[0].start === 0 && calls[0].end === expr.length) {
      return invokeBuiltinFunction(calls[0].name, calls[0].rawArgs, sheet, depth + 1);
    }
    let exprWithFunctionsResolved = expr;
    if (calls.length > 0) {
      let out = "";
      let cursor = 0;
      for (const call of calls) {
        out += expr.slice(cursor, call.start);
        const val = invokeBuiltinFunction(call.name, call.rawArgs, sheet, depth + 1);
        if (isFormulaError(val)) return val;
        const num = val === null || val === "" ? 0 : Number(val);
        if (!Number.isFinite(num)) return "#VALUE!";
        out += String(num);
        cursor = call.end;
      }
      out += expr.slice(cursor);
      exprWithFunctionsResolved = out;
    }

    // Single cell ref (optionally cross-sheet)
    const singleRefMatch = exprWithFunctionsResolved.match(/^(?:(?:'[^']+'|[A-Za-z0-9_]+)!)?\$?[A-Za-z]{1,3}\$?[1-9][0-9]*$/);
    if (singleRefMatch) {
      const { sheet: refSheet, ref } = resolveSheetAndRef(exprWithFunctionsResolved, sheet);
      if (!refSheet) return "#REF!";
      const value = evaluateCell(refSheet, ref, depth + 1);
      return value === null ? 0 : value;
    }

    // Substitute nested cell references and evaluate arithmetic expression safely
    let refError = null;
    const substituted = exprWithFunctionsResolved.replace(
      /(?:'[^']+'!|[A-Za-z0-9_]+!)?\$?[A-Za-z]{1,3}\$?[1-9][0-9]*/g,
      (token) => {
        const { sheet: refSheet, ref } = resolveSheetAndRef(token, sheet);
        if (!refSheet) {
          refError = "#REF!";
          return "0";
        }
        const val = evaluateCell(refSheet, ref, depth + 1);
        if (isFormulaError(val)) {
          refError = val;
          return "0";
        }
        const num = val === null || val === "" ? 0 : Number(val);
        if (!Number.isFinite(num)) {
          refError = "#VALUE!";
          return "0";
        }
        return String(num);
      },
    );
    if (refError) return refError;
    const result = parseArithmeticExpression(substituted, MAX_FORMULA_DEPTH);
    return Number.isFinite(result) ? result : "#ERROR!";
  };

  for (const sheet of workbook.sheets) {
    for (const cellId of Object.keys(sheet.cells)) {
      const cell = sheet.cells[cellId];
      if (typeof cell.formula === "string" && cell.formula.trim().startsWith("=")) {
        cell.computed = evaluateCell(sheet, cellId);
      } else {
        cell.computed = cell.value ?? null;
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

function applySpreadsheetOp(session, op, clock, actorId) {
  const wb = session.state;
  const findSheet = (sheetId) => wb.sheets.find((s) => s.id === sheetId || s.name === sheetId) || wb.sheets[0];

  switch (op.type) {
    case "sheet.add": {
      const id = typeof op.sheetId === "string" && op.sheetId.trim() ? op.sheetId.trim() : `sheet-${wb.sheets.length + 1}-${crypto.randomBytes(2).toString("hex")}`;
      if (wb.sheets.some((s) => s.id === id)) return { applied: false, reason: "duplicate_sheet" };
      const name = typeof op.name === "string" && op.name.trim() ? op.name.trim().slice(0, 64) : `Sheet${wb.sheets.length + 1}`;
      wb.sheets.push({ id, name, cells: {}, charts: [], objects: [] });
      return { applied: true, sheetId: id };
    }
    case "sheet.rename": {
      const sheet = findSheet(op.sheetId);
      if (!sheet) throw makeHostError("Target sheet not found.", "ERR_SHEET_NOT_FOUND");
      const name = typeof op.name === "string" ? op.name.trim().slice(0, 64) : "";
      if (!name) throw makeHostError("Sheet name is required.", "ERR_INVALID_OP");
      sheet.name = name;
      return { applied: true, sheetId: sheet.id };
    }
    case "sheet.delete": {
      if (wb.sheets.length <= 1) throw makeHostError("Workbook must retain at least one sheet.", "ERR_INVALID_OP");
      const idx = wb.sheets.findIndex((s) => s.id === op.sheetId);
      if (idx < 0) return { applied: false, reason: "not_found" };
      wb.sheets.splice(idx, 1);
      if (wb.activeSheetId === op.sheetId) wb.activeSheetId = wb.sheets[0].id;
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
      return { applied: true };
    }
    case "cell.set": {
      const sheet = findSheet(op.sheetId);
      const parsed = parseCellRef(op.cell);
      if (!sheet || !parsed) throw makeHostError(`Invalid cell reference: ${String(op.cell || "")}`, "ERR_INVALID_OP");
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
      sheet.cells[parsed.canonical] = next;
      evaluateWorkbookFormulas(wb);
      return { applied: true, sheetId: sheet.id, cell: parsed.canonical, computed: sheet.cells[parsed.canonical].computed };
    }
    case "cell.clear": {
      const sheet = findSheet(op.sheetId);
      const parsed = parseCellRef(op.cell);
      if (!sheet || !parsed) throw makeHostError(`Invalid cell reference: ${String(op.cell || "")}`, "ERR_INVALID_OP");
      delete sheet.cells[parsed.canonical];
      evaluateWorkbookFormulas(wb);
      return { applied: true, sheetId: sheet.id, cell: parsed.canonical };
    }
    case "cell.style": {
      const sheet = findSheet(op.sheetId);
      const parsed = parseCellRef(op.cell);
      if (!sheet || !parsed || !op.style || typeof op.style !== "object") {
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
// OpenXML (.xlsx / .pptx) & HTML / JSON Export Snapshots
// ---------------------------------------------------------------------------

function buildXlsxExportBuffer(session) {
  const wb = session.state;
  evaluateWorkbookFormulas(wb);
  const sheetEntries = [];
  const wbSheetsXml = [];
  const wbRelsXml = [];
  const contentTypeOverrides = [];

  wb.sheets.forEach((sheet, idx) => {
    const sheetNum = idx + 1;
    const rId = `rId${sheetNum}`;
    wbSheetsXml.push(`<sheet name="${escapeXml(sheet.name)}" sheetId="${sheetNum}" r:id="${rId}"/>`);
    wbRelsXml.push(`<Relationship Id="${rId}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${sheetNum}.xml"/>`);
    contentTypeOverrides.push(`<Override PartName="/xl/worksheets/sheet${sheetNum}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`);

    const rowsByNum = new Map();
    for (const [ref, cell] of Object.entries(sheet.cells)) {
      const parsed = parseCellRef(ref);
      if (!parsed) continue;
      if (!rowsByNum.has(parsed.row)) rowsByNum.set(parsed.row, []);
      rowsByNum.get(parsed.row).push({ col: parsed.col, ref: parsed.canonical, cell });
    }
    const rowXmlParts = [];
    for (const rowNum of [...rowsByNum.keys()].sort((a, b) => a - b)) {
      const cells = rowsByNum.get(rowNum).sort((a, b) => a.col - b.col);
      const cellXml = cells.map(({ ref, cell }) => {
        const val = cell.computed !== undefined && cell.computed !== null ? cell.computed : cell.value;
        const formulaTag = typeof cell.formula === "string" && cell.formula.startsWith("=")
          ? `<f>${escapeXml(cell.formula.slice(1))}</f>`
          : "";
        if (typeof val === "number" && Number.isFinite(val)) {
          return `<c r="${ref}">${formulaTag}<v>${val}</v></c>`;
        }
        if (typeof val === "boolean") {
          return `<c r="${ref}" t="b">${formulaTag}<v>${val ? 1 : 0}</v></c>`;
        }
        if (val === null || val === undefined) {
          return formulaTag ? `<c r="${ref}">${formulaTag}</c>` : "";
        }
        if (formulaTag) {
          return `<c r="${ref}" t="str">${formulaTag}<v>${escapeXml(String(val))}</v></c>`;
        }
        return `<c r="${ref}" t="inlineStr"><is><t>${escapeXml(String(val))}</t></is></c>`;
      }).filter(Boolean).join("");
      rowXmlParts.push(`<row r="${rowNum}">${cellXml}</row>`);
    }
    const sheetXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${rowXmlParts.join("")}</sheetData></worksheet>`;
    sheetEntries.push({ name: `xl/worksheets/sheet${sheetNum}.xml`, data: Buffer.from(sheetXml, "utf8") });
  });

  const entries = [
    {
      name: "[Content_Types].xml",
      data: Buffer.from(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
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
      data: Buffer.from(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><fonts count="1"><font/></fonts><fills count="1"><fill/></fills><borders count="1"><border/></borders><cellXfs count="1"><xf/></cellXfs></styleSheet>`, "utf8"),
    },
    ...sheetEntries,
  ];
  return buildBoundedZipBuffer(entries).buffer;
}

function buildPptxExportBuffer(session) {
  const deck = session.state;
  const slideEntries = [];
  const sldIdLst = [];
  const presRels = [];
  const overrides = [];

  deck.slides.forEach((slide, idx) => {
    const n = idx + 1;
    const rId = `rId${n}`;
    sldIdLst.push(`<p:sldId id="${255 + n}" r:id="${rId}"/>`);
    presRels.push(`<Relationship Id="${rId}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide${n}.xml"/>`);
    overrides.push(`<Override PartName="/ppt/slides/slide${n}.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/>`);

    const shapesXml = slide.elements.map((el, eIdx) => {
      const text = el.text || el.title || el.alt || `[${el.kind}]`;
      return `<p:sp><p:nvSpPr><p:cNvPr id="${eIdx + 2}" name="${escapeXml(el.id)}"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>${escapeXml(text)}</a:t></a:r></a:p></p:txBody></p:sp>`;
    }).join("");
    const slideXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">
  <p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/>${shapesXml}</p:spTree></p:cSld>
</p:sld>`;
    slideEntries.push({ name: `ppt/slides/slide${n}.xml`, data: Buffer.from(slideXml, "utf8") });

    if (slide.speakerNotes) {
      overrides.push(`<Override PartName="/ppt/notesSlides/notesSlide${n}.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.notesSlide+xml"/>`);
      const notesXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:notes xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">
  <p:cSld><p:spTree><p:sp><p:txBody><a:bodyPr/><a:p><a:r><a:t>${escapeXml(slide.speakerNotes)}</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld>
</p:notes>`;
      slideEntries.push({ name: `ppt/notesSlides/notesSlide${n}.xml`, data: Buffer.from(notesXml, "utf8") });
      const slideRelsXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rIdNotes" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/notesSlide" Target="../notesSlides/notesSlide${n}.xml"/>
</Relationships>`;
      slideEntries.push({ name: `ppt/slides/_rels/slide${n}.xml.rels`, data: Buffer.from(slideRelsXml, "utf8") });
    }
  });

  const entries = [
    {
      name: "[Content_Types].xml",
      data: Buffer.from(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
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
  <p:sldIdLst>${sldIdLst.join("")}</p:sldIdLst>
</p:presentation>`, "utf8"),
    },
    {
      name: "ppt/_rels/presentation.xml.rels",
      data: Buffer.from(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${presRels.join("")}</Relationships>`, "utf8"),
    },
    ...slideEntries,
  ];
  return buildBoundedZipBuffer(entries).buffer;
}

function buildPresentationHtmlExport(session) {
  const deck = session.state;
  const sections = deck.slides.map((slide, idx) => {
    const items = slide.elements.map((el) => {
      const label = escapeHtml(el.text || el.title || el.alt || el.kind);
      return `<div class="el el-${escapeHtml(el.kind)}">${label}</div>`;
    }).join("\n");
    const notes = slide.speakerNotes
      ? `<aside class="notes">${escapeHtml(slide.speakerNotes)}</aside>`
      : "";
    return `<section class="slide" data-index="${idx}" style="background:${escapeHtml(sanitizeCssBackground(slide.background))}"><h2>Slide ${idx + 1}</h2>${items}${notes}</section>`;
  }).join("\n");
  return `<!doctype html><html><head><meta charset="utf-8"><title>${escapeHtml(session.title)}</title></head><body>${sections}</body></html>\n`;
}

// ---------------------------------------------------------------------------
// ArtifactSessionHostLifecycle (Socket + 3-token Auth + Generation Guard)
// ---------------------------------------------------------------------------

function defaultSocketPath({ platform = process.platform, socketDir = os.tmpdir() } = {}) {
  const shortId = crypto.randomBytes(4).toString("hex");
  if (platform === "win32") {
    return `\\\\.\\pipe\\minicode-artifact-${process.pid}-${shortId}`;
  }
  // Keep Unix socket path safely under the 104-byte macOS sun_path limit.
  const dir = socketDir && socketDir.length <= 64 ? socketDir : "/tmp";
  return path.join(dir, `mc-art-${process.pid}-${shortId}.sock`);
}

function createArtifactSessionHost({
  socketPath = null,
  socketDir = os.tmpdir(),
  platform = process.platform,
  maxOps = DEFAULT_MAX_OPS,
  maxBytes = DEFAULT_MAX_BYTES,
  logger = () => {},
} = {}) {
  const emitter = new EventEmitter();
  const sessions = new Map();
  const sockets = new Set();
  const subscribersBySession = new Map();

  let server = null;
  let boundSocketPath = null;
  let disposed = false;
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
    const state = createInitialDocumentState(artifactType, initialState);
    const estimatedBytes = Buffer.byteLength(JSON.stringify(state), "utf8");
    const now = Date.now();
    const session = {
      sessionId: id,
      artifactType,
      title: typeof title === "string" && title.trim() ? title.trim().slice(0, 200) : `Untitled ${artifactType}`,
      filePath: typeof filePath === "string" && filePath.trim() ? filePath.trim() : null,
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
            const nextBlock = { id, text: String(op.text ?? ""), kind: String(op.kind || "paragraph"), _clock: effectiveClock, _actor: effectiveActor };
            if (idx >= 0) session.state.blocks[idx] = nextBlock;
            else session.state.blocks.push(nextBlock);
            res = { applied: true, blockId: id };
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

  const exportSession = ({ sessionId, format = null } = {}) => {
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

  const markSaved = ({ sessionId } = {}) => {
    const session = requireSession(sessionId);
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
          socketPath: boundSocketPath,
          sessionCount: sessions.size,
          connectedClients: sockets.size,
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

  const start = async () => {
    if (disposed) throw makeHostError("Artifact session host has been disposed.", "ERR_DISPOSED");
    if (server && boundSocketPath) return getConnectionInfo();
    const targetPath = socketPath || defaultSocketPath({ platform, socketDir });
    if (platform !== "win32") {
      try { fs.unlinkSync(targetPath); } catch { /* ignore ENOENT */ }
    }
    await new Promise((resolve, reject) => {
      const nextServer = net.createServer((socket) => {
        sockets.add(socket);
        let buffer = Buffer.alloc(0);
        const cleanupSocket = () => {
          sockets.delete(socket);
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
      });
      nextServer.once("error", reject);
      nextServer.listen(targetPath, () => {
        nextServer.removeListener("error", reject);
        if (platform !== "win32") {
          try { fs.chmodSync(targetPath, 0o600); } catch (err) {
            logger(`[artifact-session-host] failed to chmod 0o600 on ${targetPath}: ${err.message}`);
          }
        }
        server = nextServer;
        boundSocketPath = targetPath;
        resolve();
      });
    });
    logger(`[artifact-session-host] listening on ${boundSocketPath} (${currentGeneration})`);
    return getConnectionInfo();
  };

  const getConnectionInfo = () => ({
    running: Boolean(server && boundSocketPath && !disposed),
    socketPath: boundSocketPath,
    generation: currentGeneration,
    tokens: { ...tokens },
  });

  const getViewerBootstrap = () => ({
    running: Boolean(server && boundSocketPath && !disposed),
    socketPath: boundSocketPath,
    generation: currentGeneration,
    viewerToken: tokens.viewer,
  });

  const getBackendEnv = () => (boundSocketPath && !disposed ? {
    MINICODE_ARTIFACT_SESSION_SOCKET: boundSocketPath,
    MINICODE_ARTIFACT_SESSION_MCP_TOKEN: tokens.mcp,
    MINICODE_ARTIFACT_SESSION_GENERATION: currentGeneration,
  } : {});

  const dispose = async () => {
    if (disposed) return;
    disposed = true;
    for (const sock of Array.from(sockets)) {
      try { sock.destroy(); } catch { /* ignore */ }
    }
    sockets.clear();
    subscribersBySession.clear();
    sessions.clear();
    const activeServer = server;
    const activePath = boundSocketPath;
    server = null;
    boundSocketPath = null;
    if (activeServer) {
      await new Promise((resolve) => {
        try { activeServer.close(() => resolve()); } catch { resolve(); }
      });
    }
    if (activePath && platform !== "win32") {
      try { fs.unlinkSync(activePath); } catch { /* ignore */ }
    }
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
  SUPPORTED_ARTIFACT_TYPES,
  SUPPORTED_CHART_TYPES,
  DEFAULT_MAX_OPS,
  DEFAULT_MAX_BYTES,
  MAX_FORMULA_DEPTH,
};
