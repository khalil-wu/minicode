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

// ---------------------------------------------------------------------------
// Deterministic Safe Formula Evaluator (zero eval / Function)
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
  const match = /^\s*([A-Za-z]{1,3})([1-9]\d{0,4})\s*$/.exec(ref);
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

function toNumericValue(raw: unknown): number | null {
  if (typeof raw === "number" && Number.isFinite(raw)) return raw;
  if (typeof raw === "boolean") return raw ? 1 : 0;
  if (typeof raw === "string" && raw.trim() !== "") {
    const n = Number(raw.trim());
    if (Number.isFinite(n)) return n;
  }
  return null;
}

function evaluateArithmeticExpression(expr: string): number {
  const tokens: Array<{ type: "num"; value: number } | { type: "op"; value: string }> = [];
  let i = 0;
  while (i < expr.length) {
    const ch = expr[i];
    if (/\s/.test(ch)) {
      i += 1;
      continue;
    }
    if (/[0-9.]/.test(ch)) {
      let end = i + 1;
      while (end < expr.length && /[0-9.]/.test(expr[end])) end += 1;
      const num = Number(expr.slice(i, end));
      if (!Number.isFinite(num)) throw new Error("Invalid number");
      tokens.push({ type: "num", value: num });
      i = end;
      continue;
    }
    if ("+-*/()".includes(ch)) {
      tokens.push({ type: "op", value: ch });
      i += 1;
      continue;
    }
    throw new Error(`Unexpected token: ${ch}`);
  }
  let pos = 0;
  const parseExpr = (): number => {
    let left = parseTerm();
    while (pos < tokens.length && tokens[pos].type === "op" && (tokens[pos].value === "+" || tokens[pos].value === "-")) {
      const op = tokens[pos].value;
      pos += 1;
      const right = parseTerm();
      left = op === "+" ? left + right : left - right;
    }
    return left;
  };
  const parseTerm = (): number => {
    let left = parseUnary();
    while (pos < tokens.length && tokens[pos].type === "op" && (tokens[pos].value === "*" || tokens[pos].value === "/")) {
      const op = tokens[pos].value;
      pos += 1;
      const right = parseUnary();
      if (op === "/" && right === 0) throw new Error("#DIV/0!");
      left = op === "*" ? left * right : left / right;
    }
    return left;
  };
  const parseUnary = (): number => {
    if (pos < tokens.length && tokens[pos].type === "op" && (tokens[pos].value === "+" || tokens[pos].value === "-")) {
      const op = tokens[pos].value;
      pos += 1;
      const val = parseUnary();
      return op === "-" ? -val : val;
    }
    return parsePrimary();
  };
  const parsePrimary = (): number => {
    const tok = tokens[pos];
    if (!tok) throw new Error("Unexpected end");
    if (tok.type === "num") {
      pos += 1;
      return tok.value;
    }
    if (tok.type === "op" && tok.value === "(") {
      pos += 1;
      const val = parseExpr();
      if (!tokens[pos] || tokens[pos].type !== "op" || tokens[pos].value !== ")") {
        throw new Error("Missing )");
      }
      pos += 1;
      return val;
    }
    throw new Error("Unexpected token");
  };
  const result = parseExpr();
  if (pos !== tokens.length) throw new Error("Trailing tokens");
  return result;
}

export function evaluateSheetFormulas(sheet: SpreadsheetSheetRecord): void {
  const visiting = new Set<string>();
  const computedCache = new Map<string, string | number | boolean | null>();

  const resolveCell = (canonical: string): string | number | boolean | null => {
    if (computedCache.has(canonical)) return computedCache.get(canonical) ?? null;
    const cell = sheet.cells[canonical];
    if (!cell) return null;
    if (!cell.formula) {
      const val = cell.value ?? null;
      cell.computed = val;
      computedCache.set(canonical, val);
      return val;
    }
    if (visiting.has(canonical)) {
      cell.computed = "#CYCLE!";
      return "#CYCLE!";
    }
    visiting.add(canonical);
    try {
      const raw = cell.formula.trim();
      const body = raw.startsWith("=") ? raw.slice(1).trim() : raw;
      const fnMatch = /^([A-Za-z]+)\(([^()]*)\)$/.exec(body);
      let out: string | number | boolean | null = null;
      if (fnMatch) {
        const fnName = fnMatch[1].toUpperCase();
        const argParts = fnMatch[2].split(",").map((s) => s.trim()).filter(Boolean);
        const nums: number[] = [];
        for (const arg of argParts) {
          if (arg.includes(":") || parseCellRef(arg)) {
            for (const ref of expandCellRange(arg)) {
              const n = toNumericValue(resolveCell(ref));
              if (n !== null) nums.push(n);
            }
          } else {
            const n = toNumericValue(arg);
            if (n !== null) nums.push(n);
          }
        }
        if (fnName === "SUM") out = nums.reduce((a, b) => a + b, 0);
        else if (fnName === "AVERAGE" || fnName === "AVG") out = nums.length ? nums.reduce((a, b) => a + b, 0) / nums.length : 0;
        else if (fnName === "MIN") out = nums.length ? Math.min(...nums) : 0;
        else if (fnName === "MAX") out = nums.length ? Math.max(...nums) : 0;
        else if (fnName === "COUNT") out = nums.length;
        else out = `#NAME?`;
      } else {
        const replaced = body.replace(/\b([A-Za-z]{1,3}[1-9]\d{0,4})\b/g, (token) => {
          const parsed = parseCellRef(token);
          if (!parsed) return token;
          const n = toNumericValue(resolveCell(parsed.canonical));
          return String(n ?? 0);
        });
        out = evaluateArithmeticExpression(replaced);
      }
      if (typeof out === "number" && Number.isFinite(out)) {
        out = Math.round(out * 1e10) / 1e10;
      }
      cell.computed = out;
      computedCache.set(canonical, out);
      return out;
    } catch (err) {
      const msg = err instanceof Error && err.message.startsWith("#") ? err.message : "#ERROR!";
      cell.computed = msg;
      computedCache.set(canonical, msg);
      return msg;
    } finally {
      visiting.delete(canonical);
    }
  };

  for (const key of Object.keys(sheet.cells)) {
    resolveCell(key);
  }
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
  evaluateSheetFormulas(sheet);
  return { activeSheetId: sheet.id, sheets: [sheet] };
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
        evaluateSheetFormulas(s);
        return { applied: true, cell: parsed.canonical, computed: s.cells[parsed.canonical].computed };
      }
      case "cell.clear": {
        const s = findSheet(op.sheetId);
        const parsed = parseCellRef(String(op.cell || ""));
        if (!s || !parsed) return { applied: false };
        delete s.cells[parsed.canonical];
        evaluateSheetFormulas(s);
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
          background: typeof op.background === "string" ? op.background : "#ffffff",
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
      case "slide.setBackground": {
        const slide = findSlide(op.slideId);
        if (!slide) return { applied: false };
        slide.background = typeof op.background === "string" ? op.background : "#ffffff";
        return { applied: true };
      }
      case "element.upsert": {
        const slide = findSlide(op.slideId);
        const el = op.element as Partial<SlideElementRecord> | undefined;
        if (!slide || !el || !el.kind) return { applied: false };
        const id = el.id?.trim() || `el-${Date.now().toString(36)}`;
        const idx = slide.elements.findIndex((item) => item.id === id);
        const existing = idx >= 0 ? slide.elements[idx] : undefined;
        const merged: SlideElementRecord = {
          ...(existing || {}),
          ...el,
          id,
          kind: el.kind,
          x: Number.isFinite(Number(el.x)) ? Number(el.x) : (existing?.x ?? 60),
          y: Number.isFinite(Number(el.y)) ? Number(el.y) : (existing?.y ?? 60),
          width: Number.isFinite(Number(el.width)) ? Number(el.width) : (existing?.width ?? 280),
          height: Number.isFinite(Number(el.height)) ? Number(el.height) : (existing?.height ?? 140),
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
      open: true,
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
      open: true,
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
