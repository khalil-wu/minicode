#!/usr/bin/env node
/**
 * MiniCode Visualize Offline Deterministic Chart & Fragment Validator (`chart_check.mjs`)
 * Validates authored inline visualization HTML fragments without executing untrusted user code:
 * - Rejects full HTML documents (`<!doctype>`, `<html>`, `<head>`, `<body>`)
 * - Enforces byte size cap (1 MiB inline / 2 MiB dashboard)
 * - Enforces unique DOM `id`s and disallows `fetch` / `XMLHttpRequest` / `WebSocket` / disallowed CDN origins
 * - Validates every `<script type="application/json" data-viz-chart>` payload against the 16 StandardChartSpec
 *   families, finite numbers, column/row tuple alignment, reserved column names, colors, valueFormat, and comparison rules.
 */
import fs from "node:fs";
import process from "node:process";

const MAX_INLINE_BYTES = 1_000_000;
const MAX_DASHBOARD_BYTES = 2 * 1024 * 1024;
const MAX_ROWS_PER_CHART = 2_000;
const MAX_COLORS = 40;
const RESERVED_COLUMN_NAMES = new Set(["__proto__", "constructor", "prototype"]);

const ALLOWED_ORIGINS = new Set([
  "cdnjs.cloudflare.com",
  "esm.sh",
  "cdn.jsdelivr.net",
  "unpkg.com",
  "fonts.googleapis.com",
  "fonts.gstatic.com",
  "fonts.bunny.net",
  "persistent.oaistatic.com",
]);

const VALID_CHART_TYPES = new Set([
  "line",
  "area",
  "stackedArea",
  "bar",
  "horizontalBar",
  "stackedBar",
  "horizontalStackedBar",
  "stackedBar100",
  "horizontalStackedBar100",
  "sparkline",
  "scatter",
  "pie",
  "histogram",
  "waterfall",
  "heatmap",
  "leaderboard",
  "rankedList",
  "funnel",
  "boxPlot",
  "sankey",
]);

const HEX_COLOR_RE = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/;
const THEME_VAR_RE = /^var\(--(?:chart-[1-8]|viz-series-[1-6]|positive|negative|secondary|text|primary|accent|foreground|muted-foreground|blue|orange|green|red|purple|yellow)\)$/;

function isValidColor(val) {
  if (typeof val !== "string") return false;
  const trimmed = val.trim();
  return HEX_COLOR_RE.test(trimmed) || THEME_VAR_RE.test(trimmed);
}

function validateValueFormat(fmt, path, errors) {
  if (fmt === undefined) return;
  if (!fmt || typeof fmt !== "object" || Array.isArray(fmt)) {
    errors.push(`${path}.valueFormat must be an object`);
    return;
  }
  if (!["decimal", "percent", "currency"].includes(fmt.style)) {
    errors.push(`${path}.valueFormat.style must be decimal, percent, or currency`);
  }
  if (fmt.style === "currency" && (typeof fmt.currency !== "string" || !fmt.currency.trim())) {
    errors.push(`${path}.valueFormat.currency is required when style is currency`);
  }
  const minD = fmt.minimumFractionDigits;
  const maxD = fmt.maximumFractionDigits;
  for (const [k, v] of [["minimumFractionDigits", minD], ["maximumFractionDigits", maxD]]) {
    if (v !== undefined && (!Number.isInteger(v) || v < 0 || v > 15)) {
      errors.push(`${path}.valueFormat.${k} must be an integer in [0, 15]`);
    }
  }
  if (Number.isInteger(minD) && Number.isInteger(maxD) && minD > maxD) {
    errors.push(`${path}.valueFormat.minimumFractionDigits cannot exceed maximumFractionDigits`);
  }
}

function validateSingleChart(chart, label, errors) {
  if (!chart || typeof chart !== "object" || Array.isArray(chart)) {
    errors.push(`${label} must be a JSON object`);
    return;
  }
  if (typeof chart.id !== "string" || !chart.id.trim() || chart.id.length > 1000) {
    errors.push(`${label}.id must be a non-empty string (<= 1000 chars)`);
  }
  if (typeof chart.title !== "string" || !chart.title.trim() || chart.title.length > 1000) {
    errors.push(`${label}.title must be a non-empty string (<= 1000 chars)`);
  }
  if (chart.height !== undefined && chart.height !== null) {
    if (typeof chart.height !== "number" || !Number.isFinite(chart.height) || chart.height < 120 || chart.height > 800) {
      errors.push(`${label}.height must be a finite number in [120, 800]`);
    }
  }
  if (!Array.isArray(chart.rows)) {
    errors.push(`${label}.rows must be an array`);
  } else {
    if (chart.rows.length > MAX_ROWS_PER_CHART) {
      errors.push(`${label}.rows exceeds ${MAX_ROWS_PER_CHART} row limit (got ${chart.rows.length})`);
    }
    const colSet = new Set();
    if (chart.columns !== undefined) {
      if (!Array.isArray(chart.columns) || chart.columns.length === 0) {
        errors.push(`${label}.columns must be a non-empty string array`);
      } else {
        for (const col of chart.columns) {
          if (typeof col !== "string" || !col.trim()) {
            errors.push(`${label}.columns contains empty or non-string name`);
          } else if (RESERVED_COLUMN_NAMES.has(col)) {
            errors.push(`${label}.columns cannot use reserved property '${col}'`);
          } else if (colSet.has(col)) {
            errors.push(`${label}.columns contains duplicate column '${col}'`);
          } else {
            colSet.add(col);
          }
        }
        chart.rows.forEach((row, idx) => {
          if (!Array.isArray(row) || row.length !== chart.columns.length) {
            errors.push(`${label}.rows[${idx}] length must match columns (${chart.columns.length})`);
          } else {
            for (const cell of row) {
              if (typeof cell === "number" && !Number.isFinite(cell)) {
                errors.push(`${label}.rows[${idx}] contains non-finite number`);
              }
            }
          }
        });
      }
    } else {
      chart.rows.forEach((row, idx) => {
        if (!row || typeof row !== "object" || Array.isArray(row)) {
          errors.push(`${label}.rows[${idx}] must be an object when columns is omitted`);
          return;
        }
        for (const [k, v] of Object.entries(row)) {
          colSet.add(k);
          if (typeof v === "number" && !Number.isFinite(v)) {
            errors.push(`${label}.rows[${idx}].${k} is not a finite number`);
          }
        }
      });
    }
  }

  const spec = chart.spec;
  if (!spec || typeof spec !== "object" || Array.isArray(spec)) {
    errors.push(`${label}.spec must be an object`);
    return;
  }
  if (!VALID_CHART_TYPES.has(spec.type)) {
    errors.push(`${label}.spec.type '${String(spec.type)}' is not a supported StandardChartSpec family`);
  }
  validateValueFormat(spec.valueFormat, `${label}.spec`, errors);

  if (spec.colors !== undefined) {
    if (!spec.colors || typeof spec.colors !== "object" || Array.isArray(spec.colors)) {
      errors.push(`${label}.spec.colors must be a key-value map`);
    } else {
      const entries = Object.entries(spec.colors);
      if (entries.length > MAX_COLORS) {
        errors.push(`${label}.spec.colors exceeds max ${MAX_COLORS} keys`);
      }
      for (const [k, v] of entries) {
        if (!k.trim() || k.length > 160) errors.push(`${label}.spec.colors has invalid key '${k}'`);
        if (!isValidColor(v)) errors.push(`${label}.spec.colors['${k}'] has unsupported color '${String(v)}'`);
      }
    }
  }

  // Family-specific required bindings
  const t = spec.type;
  if (["line", "area", "stackedArea", "bar", "stackedBar", "stackedBar100", "sparkline"].includes(t)) {
    if (typeof spec.x !== "string" || !spec.x.trim()) errors.push(`${label}.spec.x is required for ${t}`);
    const validY = (typeof spec.y === "string" && spec.y.trim()) || (Array.isArray(spec.y) && spec.y.length > 0);
    if (!validY) errors.push(`${label}.spec.y is required for ${t}`);
  } else if (["horizontalBar", "horizontalStackedBar", "horizontalStackedBar100"].includes(t)) {
    if (typeof spec.y !== "string" || !spec.y.trim()) errors.push(`${label}.spec.y is required for ${t}`);
    const validX = (typeof spec.x === "string" && spec.x.trim()) || (Array.isArray(spec.x) && spec.x.length > 0);
    if (!validX) errors.push(`${label}.spec.x is required for ${t}`);
  } else if (t === "pie" || t === "funnel" || t === "leaderboard" || t === "rankedList") {
    if (typeof spec.category !== "string" || !spec.category.trim()) errors.push(`${label}.spec.category is required for ${t}`);
    if (typeof spec.value !== "string" || !spec.value.trim()) errors.push(`${label}.spec.value is required for ${t}`);
  } else if (t === "scatter" || t === "boxPlot") {
    if (typeof spec.x !== "string" || !spec.x.trim()) errors.push(`${label}.spec.x is required for ${t}`);
    if (typeof spec.y !== "string" || !spec.y.trim()) errors.push(`${label}.spec.y is required for ${t}`);
  } else if (t === "heatmap") {
    for (const f of ["x", "y", "value"]) {
      if (typeof spec[f] !== "string" || !spec[f].trim()) errors.push(`${label}.spec.${f} is required for heatmap`);
    }
  } else if (t === "waterfall") {
    for (const f of ["x", "y"]) {
      if (typeof spec[f] !== "string" || !spec[f].trim()) errors.push(`${label}.spec.${f} is required for waterfall`);
    }
    if (typeof spec.beginning !== "number" || !Number.isFinite(spec.beginning)) {
      errors.push(`${label}.spec.beginning must be a finite number for waterfall`);
    }
  } else if (t === "sankey") {
    if (!Array.isArray(spec.stages) || spec.stages.length < 2 || spec.stages.length > 4) {
      errors.push(`${label}.spec.stages must have 2..4 stage names for sankey`);
    }
    if (typeof spec.value !== "string" || !spec.value.trim()) errors.push(`${label}.spec.value is required for sankey`);
  } else if (t === "histogram") {
    if (!["raw", "binned"].includes(spec.input)) {
      errors.push(`${label}.spec.input must be 'raw' or 'binned' for histogram`);
    }
  }
}

export function checkFragmentHtml(html, { dashboard = false } = {}) {
  const errors = [];
  const warnings = [];
  const bytes = Buffer.byteLength(html, "utf8");
  const limit = dashboard ? MAX_DASHBOARD_BYTES : MAX_INLINE_BYTES;
  if (bytes > limit) {
    errors.push(`Fragment size (${bytes} bytes) exceeds limit (${limit} bytes).`);
  }
  if (/<!doctype\b/i.test(html) || /<\s*(?:html|head|body)\b/i.test(html)) {
    errors.push("source must be an HTML fragment, not a complete document (no <!doctype>, <html>, <head>, or <body>).");
  }

  // Unique ID check
  const seenIds = new Set();
  const idRe = /\bid\s*=\s*(?:"([^"]+)"|'([^']+)')/gi;
  let idMatch;
  while ((idMatch = idRe.exec(html)) !== null) {
    const id = (idMatch[1] ?? idMatch[2] ?? "").trim();
    if (!id) continue;
    if (seenIds.has(id)) errors.push(`Duplicate DOM id '${id}'.`);
    seenIds.add(id);
  }

  // Inspect scripts for disallowed network APIs, untrusted CDN hosts, and JSON chart configs
  const scriptRe = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi;
  let scriptMatch;
  let chartIndex = 0;
  while ((scriptMatch = scriptRe.exec(html)) !== null) {
    const attrs = scriptMatch[1] || "";
    const body = scriptMatch[2] || "";
    const srcMatch = attrs.match(/\bsrc\s*=\s*(?:"([^"]+)"|'([^']+)')/i);
    if (srcMatch) {
      const src = (srcMatch[1] ?? srcMatch[2] ?? "").trim();
      if (/^https?:\/\//i.test(src)) {
        try {
          const parsed = new URL(src);
          if (!ALLOWED_ORIGINS.has(parsed.hostname)) {
            errors.push(`Disallowed external script origin: ${parsed.origin}`);
          }
        } catch {
          errors.push(`Malformed script src URL: ${src}`);
        }
      }
    }
    if (/\bdata-viz-chart\b/i.test(attrs)) {
      chartIndex += 1;
      let parsed;
      try {
        parsed = JSON.parse(body);
      } catch (err) {
        errors.push(`Chart #${chartIndex} contains invalid JSON: ${err.message}`);
        continue;
      }
      if (Array.isArray(parsed?.charts)) {
        const extraKeys = Object.keys(parsed).filter((k) => k !== "charts");
        if (extraKeys.length > 0) {
          errors.push(`Comparison wrapper #${chartIndex} may only contain 'charts' (extra: ${extraKeys.join(", ")})`);
        }
        if (parsed.charts.length < 2 || parsed.charts.length > 3) {
          errors.push(`Comparison wrapper #${chartIndex} must contain 2..3 charts.`);
        }
        const compIds = new Set();
        parsed.charts.forEach((child, idx) => {
          validateSingleChart(child, `chart[${chartIndex}].charts[${idx}]`, errors);
          if (child?.id) {
            if (compIds.has(child.id)) errors.push(`Comparison wrapper #${chartIndex} has duplicate chart id '${child.id}'.`);
            compIds.add(child.id);
          }
        });
      } else {
        validateSingleChart(parsed, `chart[${chartIndex}]`, errors);
      }
      continue;
    }

    // Active JS script checks
    if (!/\btype\s*=\s*["']application\/json["']/i.test(attrs)) {
      if (/\b(?:fetch|XMLHttpRequest|WebSocket|EventSource)\s*\(/.test(body) || /\bnew\s+(?:XMLHttpRequest|WebSocket|EventSource)\b/.test(body)) {
        errors.push("Inline visualization scripts must not issue network calls (fetch/XHR/WebSocket).");
      }
      if (/\bdocument\.currentScript\b/.test(body)) {
        warnings.push("Avoid document.currentScript; select the fragment root by unique id via document.getElementById(...).");
      }
    }
  }

  return { ok: errors.length === 0, bytes, chartCount: chartIndex, errors, warnings };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const args = process.argv.slice(2);
  const dashboard = args.includes("--dashboard");
  const fileArg = args.find((a) => !a.startsWith("--"));
  const html = fileArg ? fs.readFileSync(fileArg, "utf8") : fs.readFileSync(0, "utf8");
  const report = checkFragmentHtml(html, { dashboard });
  process.stdout.write(JSON.stringify(report, null, 2) + "\n");
  if (!report.ok) process.exit(1);
}
