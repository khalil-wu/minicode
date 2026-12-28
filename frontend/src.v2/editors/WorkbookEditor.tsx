import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
} from "react";
import {
  BarChart3,
  Download,
  FolderOpen,
  Plus,
  RefreshCw,
  Save,
  Table2,
  Trash2,
  X,
} from "../lib/icons";
import type { WorkspaceRequestOwner } from "../protocol/workspace-owner";
import { useI18n } from "../i18n";
import {
  desktop,
  isDesktop,
  type ArtifactChartType,
  type ArtifactSessionSnapshot,
  type SpreadsheetArtifactState,
  type SpreadsheetCellRecord,
} from "../desktop/runtime";
import {
  artifactSessionClient,
  buildInitialSpreadsheetFromCsv,
  columnIndexToLetters,
  parseCellRef,
  SUPPORTED_ARTIFACT_CHART_TYPES,
  type ArtifactSourceFormat,
} from "../lib/artifact-session-client";
import { hasOtherActiveFocusTrap, isImeComposingEvent, useEscapeKey, useFocusTrap } from "../hooks/useFocusTrap";
import { useWorkbenchFocusGuard } from "../hooks/useWorkbenchFocusGuard";
import { saveBlobFile } from "../lib/save-blob";
import { showConfirm } from "../overlays/DialogService";
import { pushToast } from "../overlays/ToastContainer";
import { ArtifactChartSvg } from "./ArtifactChartSvg";
import "./WorkbookEditor.css";

export interface WorkbookEditorProps {
  sessionId?: string | null;
  filePath?: string | null;
  workspaceRoot?: string | null;
  workspaceOwner?: WorkspaceRequestOwner | null;
  title?: string;
  initialCsvContent?: string;
  delimiter?: "," | "\t";
  sourceFormat?: ArtifactSourceFormat;
  sourceBytesBase64?: string;
  onClose: () => void;
}

const DEFAULT_COLS = 10;
const DEFAULT_ROWS = 20;
const MAX_GRID_COLS = 500;
const MIN_MAX_GRID_ROWS = 500;
const ROW_HEIGHT_PX = 28;
const VIRTUAL_ROW_THRESHOLD = 260;
const VIRTUAL_OVERSCAN_ROWS = 24;
const VIRTUAL_DEFAULT_WINDOW = 60;

interface CellCoord {
  col: number; // 0-based
  row: number; // 0-based
}

interface SelectionBounds {
  minCol: number;
  maxCol: number;
  minRow: number;
  maxRow: number;
}

interface InlineCellDraft {
  sessionId: string;
  sheetId: string;
  ref: string;
  originalValue: string;
  value: string;
}

type WorkbookSnapshot = ArtifactSessionSnapshot<SpreadsheetArtifactState>;

function mergeWorkbookSnapshot(current: WorkbookSnapshot | null, incoming: WorkbookSnapshot): WorkbookSnapshot | null {
  if (current?.sessionId !== incoming.sessionId || incoming.revision < current.revision) return current;
  if (incoming.revision > current.revision) return incoming;

  // Saving and pausing can change the session without advancing its revision.
  const latestSave = current.lastSavedRevision > incoming.lastSavedRevision ? current : incoming;
  const pause = current.paused ? current : incoming;
  return pause.paused && !latestSave.paused
    ? { ...latestSave, paused: true, pauseReason: pause.pauseReason, syncState: "paused" }
    : latestSave;
}

function coordToRef(coord: CellCoord): string {
  return `${columnIndexToLetters(Math.max(0, coord.col))}${Math.max(0, coord.row) + 1}`;
}

function normalizeBounds(a: CellCoord, b: CellCoord): SelectionBounds {
  return {
    minCol: Math.min(a.col, b.col),
    maxCol: Math.max(a.col, b.col),
    minRow: Math.min(a.row, b.row),
    maxRow: Math.max(a.row, b.row),
  };
}

function formatSelectionAddress(anchor: CellCoord, focus: CellCoord): string {
  const startRef = coordToRef(anchor);
  const endRef = coordToRef(focus);
  return startRef === endRef ? startRef : `${startRef}:${endRef}`;
}

function base64ToBlob(base64: string, mimeType: string): Blob {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new Blob([bytes], { type: mimeType });
}

function getExactNumericText(cell: SpreadsheetCellRecord | undefined): string | null {
  if (!cell) return null;
  const rawText = cell.formula ? cell.computedNumericText : cell.numericSourceText;
  if (typeof rawText !== "string") return null;
  const val = cell.computed ?? cell.value;
  if (typeof val !== "number" || !Number.isFinite(val)) return null;
  const trimmed = rawText.trim();
  if (trimmed === "") return null;
  const parsed = Number(trimmed);
  return Number.isFinite(parsed) && parsed === val ? rawText : null;
}

function formatCellDisplay(cell: SpreadsheetCellRecord | undefined): string {
  if (!cell) return "";
  const val = cell.computed ?? cell.value;
  if (val === null || val === undefined) return "";
  if (typeof val === "number" && cell.style?.numberFormat) {
    if (cell.style.numberFormat === "currency") {
      return `$${val.toFixed(2)}`;
    }
    if (cell.style.numberFormat === "percent") {
      return `${(val * 100).toFixed(1)}%`;
    }
  }
  return getExactNumericText(cell) ?? String(val);
}

function inferDelimiter(
  delimiter?: "," | "\t",
  sourceFormat?: ArtifactSourceFormat,
  filePath?: string | null,
  title?: string,
): "," | "\t" {
  if (delimiter === "\t" || delimiter === ",") return delimiter;
  if (sourceFormat === "tsv") return "\t";
  if (sourceFormat === "csv") return ",";
  const target = (filePath || title || "").trim().toLowerCase();
  return target.endsWith(".tsv") ? "\t" : ",";
}

export function WorkbookEditor({
  sessionId: initialSessionId,
  filePath,
  workspaceRoot,
  workspaceOwner,
  title,
  initialCsvContent,
  delimiter: propDelimiter,
  sourceFormat,
  sourceBytesBase64,
  onClose,
}: WorkbookEditorProps) {
  const { locale } = useI18n();
  const isEn = locale === "en-US";
  // The default title belongs to the document. Translating the UI must not reopen it.
  const [untitledName] = useState(isEn ? "Untitled Workbook" : "未命名工作簿");
  const dialogRef = useFocusTrap(true);
  const inlineFocusRafRef = useRef<number | null>(null);
  const revealCellRafRef = useRef<number | null>(null);
  const cancelPendingInlineFocus = useCallback(() => {
    if (inlineFocusRafRef.current !== null) {
      cancelAnimationFrame(inlineFocusRafRef.current);
      inlineFocusRafRef.current = null;
    }
  }, []);
  const cancelPendingRevealCell = useCallback(() => {
    if (revealCellRafRef.current !== null) {
      cancelAnimationFrame(revealCellRafRef.current);
      revealCellRafRef.current = null;
    }
  }, []);
  useEffect(() => cancelPendingInlineFocus, [cancelPendingInlineFocus]);
  useEffect(() => cancelPendingRevealCell, [cancelPendingRevealCell]);
  // WorkbookEditor owns a modal focus trap itself, so check the real focus trap
  // stack for any other active trap before reclaiming focus.
  const focusInlineInput = useCallback(() => {
    cancelPendingInlineFocus();
    inlineFocusRafRef.current = requestAnimationFrame(() => {
      inlineFocusRafRef.current = null;
      if (hasOtherActiveFocusTrap(dialogRef.current)) return;
      inlineInputRef.current?.focus();
    });
  }, [cancelPendingInlineFocus, dialogRef]);
  useWorkbenchFocusGuard(true);
  const handleCloseRef = useRef<() => Promise<void>>(async () => {});
  useEscapeKey(() => { void handleCloseRef.current(); }, true, dialogRef);
  const [snapshot, setSnapshot] = useState<WorkbookSnapshot | null>(null);
  const acceptSnapshot = useCallback((next: WorkbookSnapshot) => {
    setSnapshot(current => mergeWorkbookSnapshot(current, next));
  }, []);
  const refreshSnapshot = useCallback(async (sessionId: string, minimumRevision?: number) => {
    const latest = await artifactSessionClient.get<SpreadsheetArtifactState>(sessionId);
    if (latest?.sessionId !== sessionId || !latest.state
      || (minimumRevision !== undefined && latest.revision < minimumRevision)) return null;
    acceptSnapshot(latest);
    return latest;
  }, [acceptSnapshot]);
  const [sessionMode, setSessionMode] = useState<"desktop-host" | "local-browser">("local-browser");
  const [activeSheetId, setActiveSheetId] = useState<string>("sheet-1");

  // FE-005: Active cell, range selection, editable name box, inline cell editor & dynamic viewport
  const [activeCoord, setActiveCoord] = useState<CellCoord>({ col: 0, row: 0 });
  const [selectionAnchor, setSelectionAnchor] = useState<CellCoord>({ col: 0, row: 0 });
  const [isPointerSelecting, setIsPointerSelecting] = useState<boolean>(false);
  const [addressDraft, setAddressDraft] = useState<string>("A1");
  const [formulaDraft, setFormulaDraft] = useState<string | null>(null);
  const formulaEditRef = useRef<{ value: string; pending?: Promise<boolean> } | null>(null);
  const updateFormulaDraft = useCallback((value: string | null) => {
    // Escape can move focus and fire blur before the cleared value renders.
    formulaEditRef.current = value === null ? null : { value };
    setFormulaDraft(value);
  }, []);
  const [inlineEdit, setInlineEdit] = useState<InlineCellDraft | null>(null);
  const inlineEditRef = useRef<InlineCellDraft | null>(null);
  const updateInlineEdit = useCallback((edit: InlineCellDraft | null) => {
    // Focus can fire blur synchronously before React renders the cleared draft.
    inlineEditRef.current = edit;
    setInlineEdit(edit);
    if (!edit) cancelPendingInlineFocus();
  }, [cancelPendingInlineFocus]);
  const [expandedCols, setExpandedCols] = useState<number>(DEFAULT_COLS);
  const [expandedRows, setExpandedRows] = useState<number>(DEFAULT_ROWS);
  const [scrollTop, setScrollTop] = useState<number>(0);
  const [viewportHeight, setViewportHeight] = useState<number>(0);

  const [chartType, setChartType] = useState<ArtifactChartType>("bar");
  const [chartTitle, setChartTitle] = useState<string>("");
  const [statusMessage, setStatusMessage] = useState<string>("");
  const [saveError, setSaveError] = useState<string>("");
  const [saving, setSaving] = useState<boolean>(false);
  const [loading, setLoading] = useState<boolean>(true);
  const [error, setError] = useState<string>("");

  const ownedSessionIdRef = useRef<string | null>(null);
  const snapshotRef = useRef<WorkbookSnapshot | null>(null);
  const savePromiseRef = useRef<Promise<boolean> | null>(null);
  const gridWrapRef = useRef<HTMLDivElement>(null);
  const inlineInputRef = useRef<HTMLInputElement>(null);

  useLayoutEffect(() => { snapshotRef.current = snapshot; }, [snapshot]);

  // Resolve route-supplied source bytes/format/delimiter when mounted via App.tsx
  const effectiveDelimiter = inferDelimiter(
    propDelimiter,
    sourceFormat,
    filePath,
    title,
  );

  const selectedCell = useMemo(() => coordToRef(activeCoord), [activeCoord]);
  const selectionBounds = useMemo(
    () => normalizeBounds(selectionAnchor, activeCoord),
    [selectionAnchor, activeCoord],
  );

  useEffect(() => {
    setAddressDraft(formatSelectionAddress(selectionAnchor, activeCoord));
  }, [selectionAnchor, activeCoord]);

  useEffect(() => () => {
    const owned = ownedSessionIdRef.current;
    ownedSessionIdRef.current = null;
    if (owned) {
      void artifactSessionClient.close(owned).catch(() => {});
    }
  }, []);

  useEffect(() => {
    const handlePointerUp = () => setIsPointerSelecting(false);
    window.addEventListener("pointerup", handlePointerUp);
    window.addEventListener("mouseup", handlePointerUp);
    return () => {
      window.removeEventListener("pointerup", handlePointerUp);
      window.removeEventListener("mouseup", handlePointerUp);
    };
  }, []);

  // Measure grid scroll viewport height for virtualized large sheets
  useEffect(() => {
    const el = gridWrapRef.current;
    if (!el) return;
    const syncHeight = () => {
      if (el.clientHeight > 0) setViewportHeight(el.clientHeight);
    };
    syncHeight();
    if (typeof ResizeObserver !== "undefined") {
      const ro = new ResizeObserver(syncHeight);
      ro.observe(el);
      return () => ro.disconnect();
    }
    return undefined;
  }, [loading]);

  // Initialize / import existing workbook or CSV/TSV
  useEffect(() => {
    let active = true;
    const init = async () => {
      setLoading(true);
      setError("");
      setSaveError("");
      try {
        if (initialSessionId) {
          const existing = await artifactSessionClient.get<SpreadsheetArtifactState>(initialSessionId);
          if (existing && active) {
            setSnapshot(current => current?.sessionId === existing.sessionId
              ? mergeWorkbookSnapshot(current, existing) : existing);
            setSessionMode(artifactSessionClient.hasDesktopHost() ? "desktop-host" : "local-browser");
            setActiveSheetId(existing.state?.activeSheetId || existing.state?.sheets?.[0]?.id || "sheet-1");
            setLoading(false);
            return;
          }
        }
        const initialState = initialCsvContent !== undefined
          ? buildInitialSpreadsheetFromCsv(
              initialCsvContent,
              (title || filePath?.split(/[/\\]/).pop() || "Sheet1").replace(/\.(csv|tsv)$/i, "").slice(0, 31) || "Sheet1",
              { delimiter: effectiveDelimiter },
            )
          : undefined;
        const handle = await artifactSessionClient.create<SpreadsheetArtifactState>({
          sessionId: initialSessionId ?? null,
          artifactType: "spreadsheet",
          title: title || filePath?.split(/[/\\]/).pop() || untitledName,
          filePath: filePath ?? null,
          initialState,
          sourceBytesBase64: initialState ? undefined : sourceBytesBase64,
          sourceFormat,
          delimiter: effectiveDelimiter,
        }, workspaceRoot ? { root: workspaceRoot, owner: workspaceOwner } : undefined);
        if (!active) {
          if (!initialSessionId) {
            void artifactSessionClient.close(handle.snapshot.sessionId).catch(() => {});
          }
          return;
        }
        if (!initialSessionId) {
          ownedSessionIdRef.current = handle.snapshot.sessionId;
        }
        setSessionMode(handle.mode);
        setSnapshot(handle.snapshot);
        setActiveSheetId(handle.snapshot.state?.activeSheetId || handle.snapshot.state?.sheets?.[0]?.id || "sheet-1");
      } catch (err) {
        if (active) setError(err instanceof Error ? err.message : String(err));
      } finally {
        if (active) setLoading(false);
      }
    };
    void init();
    return () => {
      active = false;
    };
  }, [
    filePath,
    workspaceRoot,
    workspaceOwner,
    initialCsvContent,
    initialSessionId,
    untitledName,
    title,
    effectiveDelimiter,
    sourceFormat,
    sourceBytesBase64,
  ]);

  useEffect(() => {
    const sid = snapshot?.sessionId;
    if (!sid) return;
    return artifactSessionClient.onEvent((event) => {
      if (event.sessionId !== sid) return;
      if (event.snapshot?.artifactType === "spreadsheet" && event.snapshot.state) {
        acceptSnapshot(event.snapshot as WorkbookSnapshot);
        return;
      }
      if (event.event !== "session.patched" && event.event !== "session.saved" && event.event !== "session.paused") return;

      const current = snapshotRef.current;
      if (current?.sessionId !== sid) return;
      const { revision } = event;
      if (revision === undefined || revision > current.revision) {
        void refreshSnapshot(sid, revision).catch(() => {});
      }
      if (event.event === "session.saved") {
        setSnapshot(prev => prev?.sessionId === sid && prev.revision === revision && prev.dirty
          ? { ...prev, dirty: false, lastSavedRevision: prev.revision, syncState: prev.paused ? "paused" : "synced" }
          : prev);
      } else if (event.event === "session.paused") {
        setSnapshot(prev => prev?.sessionId === sid && prev.revision === revision
          ? { ...prev, paused: true, pauseReason: event.reason || prev.pauseReason, syncState: "paused" }
          : prev);
      }
    });
  }, [snapshot?.sessionId, acceptSnapshot, refreshSnapshot]);

  const sheets = snapshot?.state?.sheets ?? [];
  const activeSheet = useMemo(
    () => sheets.find((s) => s.id === activeSheetId) || sheets[0] || null,
    [activeSheetId, sheets],
  );
  const selectedCellRecord = activeSheet?.cells?.[selectedCell];
  const cellInput = selectedCellRecord?.formula ?? getExactNumericText(selectedCellRecord) ?? String(selectedCellRecord?.value ?? "");
  const formulaInput = formulaDraft ?? cellInput;
  const dirty = snapshot?.dirty || formulaDraft !== null;

  // Compute true usedRange across all populated cells in the active sheet (FE-005)
  const usedRange = useMemo(() => {
    let maxCol = -1;
    let maxRow = -1;
    if (activeSheet?.cells) {
      for (const ref of Object.keys(activeSheet.cells)) {
        const parsed = parseCellRef(ref);
        if (!parsed) continue;
        if (parsed.col > maxCol) maxCol = parsed.col;
        if (parsed.row > maxRow) maxRow = parsed.row;
      }
    }
    return { maxCol, maxRow };
  }, [activeSheet]);

  const maxAllowedRows = Math.max(MIN_MAX_GRID_ROWS, usedRange.maxRow + 50);
  const totalCols = Math.min(
    MAX_GRID_COLS,
    Math.max(DEFAULT_COLS, expandedCols, usedRange.maxCol + 4, activeCoord.col + 3, selectionBounds.maxCol + 2),
  );
  const totalRows = Math.min(
    maxAllowedRows,
    Math.max(DEFAULT_ROWS, expandedRows, usedRange.maxRow + 10, activeCoord.row + 6, selectionBounds.maxRow + 2),
  );

  // Virtual row windowing for large sheets (> 260 rows) while guaranteeing active row is mounted
  const rowWindow = useMemo(() => {
    if (totalRows <= VIRTUAL_ROW_THRESHOLD) {
      return { startRow: 0, endRow: totalRows - 1, topSpacerPx: 0, bottomSpacerPx: 0 };
    }
    let startRow: number;
    let endRow: number;
    if (viewportHeight > 0) {
      const visibleCount = Math.max(15, Math.ceil(viewportHeight / ROW_HEIGHT_PX));
      const scrollRow = Math.floor(scrollTop / ROW_HEIGHT_PX);
      startRow = Math.max(0, scrollRow - VIRTUAL_OVERSCAN_ROWS);
      endRow = Math.min(totalRows - 1, scrollRow + visibleCount + VIRTUAL_OVERSCAN_ROWS);
      if (activeCoord.row < startRow || activeCoord.row > endRow) {
        startRow = Math.max(0, activeCoord.row - VIRTUAL_OVERSCAN_ROWS);
        endRow = Math.min(totalRows - 1, activeCoord.row + visibleCount + VIRTUAL_OVERSCAN_ROWS);
      }
    } else {
      startRow = Math.max(0, activeCoord.row - Math.floor(VIRTUAL_DEFAULT_WINDOW / 2));
      endRow = Math.min(totalRows - 1, startRow + VIRTUAL_DEFAULT_WINDOW - 1);
      startRow = Math.max(0, endRow - VIRTUAL_DEFAULT_WINDOW + 1);
    }
    return {
      startRow,
      endRow,
      topSpacerPx: startRow * ROW_HEIGHT_PX,
      bottomSpacerPx: Math.max(0, (totalRows - 1 - endRow) * ROW_HEIGHT_PX),
    };
  }, [totalRows, viewportHeight, scrollTop, activeCoord.row]);

  const cols = useMemo(() => Array.from({ length: totalCols }, (_, i) => columnIndexToLetters(i)), [totalCols]);
  const visibleRowNumbers = useMemo(() => {
    const out: number[] = [];
    for (let r = rowWindow.startRow; r <= rowWindow.endRow; r += 1) {
      out.push(r + 1);
    }
    return out;
  }, [rowWindow.startRow, rowWindow.endRow]);

  // Show the imported value on first render. A later passive effect can overwrite the first keystroke.
  useLayoutEffect(() => {
    updateFormulaDraft(null);
  }, [snapshot?.sessionId, activeSheet?.id, selectedCell, updateFormulaDraft]);

  // A session patch can acknowledge this input before the apply reply arrives.
  useLayoutEffect(() => {
    if (formulaEditRef.current?.value === cellInput) updateFormulaDraft(null);
  }, [cellInput, updateFormulaDraft]);

  useLayoutEffect(() => {
    const edit = inlineEditRef.current;
    if (edit && (edit.sessionId !== snapshot?.sessionId || edit.sheetId !== activeSheet?.id)) {
      updateInlineEdit(null);
    }
  }, [snapshot?.sessionId, activeSheet?.id, updateInlineEdit]);

  const revealCell = useCallback((coord: CellCoord) => {
    const ref = coordToRef(coord);
    const wrap = gridWrapRef.current;
    if (!wrap) return;
    cancelPendingRevealCell();
    revealCellRafRef.current = requestAnimationFrame(() => {
      revealCellRafRef.current = null;
      const td = wrap.querySelector<HTMLElement>(`td[data-cell-ref="${ref}"]`);
      if (td) {
        td.scrollIntoView?.({ block: "nearest", inline: "nearest" });
      } else if (totalRows > VIRTUAL_ROW_THRESHOLD) {
        const targetTop = Math.max(0, coord.row * ROW_HEIGHT_PX - Math.floor((wrap.clientHeight || 300) / 2));
        wrap.scrollTop = targetTop;
        setScrollTop(targetTop);
      }
    });
  }, [cancelPendingRevealCell, totalRows]);

  const selectCoord = useCallback(
    (next: CellCoord, { extendSelection = false, focusGrid = false } = {}) => {
      const clamped: CellCoord = {
        col: Math.max(0, Math.min(MAX_GRID_COLS - 1, next.col)),
        row: Math.max(0, Math.min(maxAllowedRows - 1, next.row)),
      };
      setActiveCoord(clamped);
      if (!extendSelection) {
        setSelectionAnchor(clamped);
      }
      if (clamped.col + 3 > expandedCols) {
        setExpandedCols(Math.min(MAX_GRID_COLS, clamped.col + 6));
      }
      if (clamped.row + 5 > expandedRows) {
        setExpandedRows(Math.min(maxAllowedRows, clamped.row + 15));
      }
      revealCell(clamped);
      if (focusGrid && !hasOtherActiveFocusTrap(dialogRef.current)) {
        gridWrapRef.current?.focus({ preventScroll: true });
      }
    },
    [dialogRef, expandedCols, expandedRows, maxAllowedRows, revealCell],
  );

  const applyOps = async (ops: Array<Record<string, unknown> & { type: string }>) => {
    if (!snapshot) return false;
    const { sessionId } = snapshot;
    try {
      const res = await artifactSessionClient.applyOps<SpreadsheetArtifactState>(sessionId, ops);
      acceptSnapshot(res.snapshot);
      if (snapshotRef.current?.sessionId === sessionId) setStatusMessage("");
      return !res.results.some(result => result.applied === false);
    } catch (err) {
      if (snapshotRef.current?.sessionId !== sessionId) return false;
      const msg = err instanceof Error ? err.message : String(err);
      setStatusMessage(msg);
      pushToast(msg, "error");
      return false;
    }
  };

  const commitCellValue = async (cellRef: string, rawInput: string, sheetId = activeSheet?.id) => {
    if (!sheetId) return false;
    const trimmed = rawInput.trim();
    if (!trimmed) {
      return applyOps([{ type: "cell.clear", sheetId, cell: cellRef }]);
    }
    if (trimmed.startsWith("=")) {
      return applyOps([{ type: "cell.set", sheetId, cell: cellRef, formula: trimmed }]);
    }
    const asNumber = Number(trimmed);
    const isNumeric = Number.isFinite(asNumber) && trimmed !== "" && trimmed === rawInput;
    const value = isNumeric ? asNumber : rawInput;
    const numericSourceText = isNumeric && String(asNumber) !== rawInput ? rawInput : undefined;
    return applyOps([{
      type: "cell.set",
      sheetId,
      cell: cellRef,
      value,
      ...(numericSourceText !== undefined ? { numericSourceText } : {}),
    }]);
  };

  // Codex 664628.5d9ad824e4.js, commitPendingCellEdit and exportFile.
  // Blur, Apply and the following file action must share a single submission.
  const commitFormulaDraft = () => {
    const edit = formulaEditRef.current;
    if (!edit) return null;
    edit.pending ??= commitCellValue(selectedCell, edit.value).then(applied => {
      edit.pending = undefined;
      if (applied && edit === formulaEditRef.current) updateFormulaDraft(null);
      return applied && !formulaEditRef.current && snapshotRef.current?.sessionId === snapshot?.sessionId;
    });
    return edit.pending;
  };

  const startInlineEdit = (ref: string, originalValue: string, value = originalValue) => {
    if (!snapshot || !activeSheet) return;
    updateInlineEdit({ sessionId: snapshot.sessionId, sheetId: activeSheet.id, ref, originalValue, value });
    focusInlineInput();
  };

  const commitInlineEdit = async () => {
    const edit = inlineEditRef.current;
    if (!edit) return;
    updateInlineEdit(null);
    if (edit.value !== edit.originalValue && edit.sessionId === snapshot?.sessionId) {
      await commitCellValue(edit.ref, edit.value, edit.sheetId);
    }
  };

  const clearSelectedRange = async () => {
    if (!activeSheet) return;
    const ops: Array<Record<string, unknown> & { type: string }> = [];
    for (let r = selectionBounds.minRow; r <= selectionBounds.maxRow; r += 1) {
      for (let c = selectionBounds.minCol; c <= selectionBounds.maxCol; c += 1) {
        const ref = coordToRef({ col: c, row: r });
        if (activeSheet.cells[ref]) {
          ops.push({ type: "cell.clear", sheetId: activeSheet.id, cell: ref });
        }
      }
    }
    if (ops.length > 0) {
      await applyOps(ops);
    }
  };

  const updateCellStyle = async (stylePatch: Record<string, unknown>) => {
    if (!activeSheet) return;
    const ops: Array<Record<string, unknown> & { type: string }> = [];
    for (let r = selectionBounds.minRow; r <= selectionBounds.maxRow; r += 1) {
      for (let c = selectionBounds.minCol; c <= selectionBounds.maxCol; c += 1) {
        ops.push({ type: "cell.style", sheetId: activeSheet.id, cell: coordToRef({ col: c, row: r }), style: stylePatch });
      }
    }
    await applyOps(ops);
  };

  const handleAddressJump = () => {
    const raw = addressDraft.trim();
    if (!raw) {
      setAddressDraft(formatSelectionAddress(selectionAnchor, activeCoord));
      return;
    }
    if (raw.includes(":")) {
      const [startRaw, endRaw] = raw.split(":");
      const start = parseCellRef(startRaw);
      const end = parseCellRef(endRaw);
      if (start && end) {
        const clampedStart = { col: Math.min(MAX_GRID_COLS - 1, start.col), row: Math.min(maxAllowedRows - 1, start.row) };
        const clampedEnd = { col: Math.min(MAX_GRID_COLS - 1, end.col), row: Math.min(maxAllowedRows - 1, end.row) };
        setSelectionAnchor(clampedStart);
        selectCoord(clampedEnd, { extendSelection: true, focusGrid: true });
        return;
      }
    }
    const single = parseCellRef(raw);
    if (single) {
      selectCoord({ col: single.col, row: single.row }, { extendSelection: false, focusGrid: true });
    } else {
      setAddressDraft(formatSelectionAddress(selectionAnchor, activeCoord));
    }
  };

  const handleGridKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (isImeComposingEvent(event)) {
      if (event.key === "Escape") event.stopPropagation();
      return;
    }
    if (event.defaultPrevented) return;
    if (inlineEditRef.current) return;

    const mod = event.metaKey || event.ctrlKey;
    const shift = event.shiftKey;

    if (event.key === "ArrowUp" || event.key === "ArrowDown" || event.key === "ArrowLeft" || event.key === "ArrowRight") {
      event.preventDefault();
      let nextCol = activeCoord.col;
      let nextRow = activeCoord.row;
      if (mod) {
        if (event.key === "ArrowUp") nextRow = 0;
        else if (event.key === "ArrowDown") nextRow = Math.max(usedRange.maxRow, totalRows - 1);
        else if (event.key === "ArrowLeft") nextCol = 0;
        else if (event.key === "ArrowRight") nextCol = Math.max(usedRange.maxCol, totalCols - 1);
      } else {
        if (event.key === "ArrowUp") nextRow -= 1;
        else if (event.key === "ArrowDown") nextRow += 1;
        else if (event.key === "ArrowLeft") nextCol -= 1;
        else if (event.key === "ArrowRight") nextCol += 1;
      }
      selectCoord({ col: nextCol, row: nextRow }, { extendSelection: shift });
      return;
    }

    if (event.key === "Tab") {
      event.preventDefault();
      selectCoord({ col: activeCoord.col + (shift ? -1 : 1), row: activeCoord.row });
      return;
    }

    if (event.key === "Enter") {
      event.preventDefault();
      selectCoord({ col: activeCoord.col, row: activeCoord.row + (shift ? -1 : 1) });
      return;
    }

    if (event.key === "Home") {
      event.preventDefault();
      selectCoord({ col: 0, row: mod ? 0 : activeCoord.row }, { extendSelection: shift });
      return;
    }

    if (event.key === "End") {
      event.preventDefault();
      const targetCol = Math.max(0, usedRange.maxCol);
      const targetRow = mod ? Math.max(0, usedRange.maxRow) : activeCoord.row;
      selectCoord({ col: targetCol, row: targetRow }, { extendSelection: shift });
      return;
    }

    if (event.key === "PageDown" || event.key === "PageUp") {
      event.preventDefault();
      const delta = event.key === "PageDown" ? 20 : -20;
      selectCoord({ col: activeCoord.col, row: activeCoord.row + delta }, { extendSelection: shift });
      return;
    }

    if (event.key === "Delete" || event.key === "Backspace") {
      event.preventDefault();
      void clearSelectedRange();
      return;
    }

    if (event.key === "F2") {
      event.preventDefault();
      startInlineEdit(selectedCell, cellInput);
      return;
    }

    if (!mod && !event.altKey && event.key.length === 1) {
      event.preventDefault();
      startInlineEdit(selectedCell, cellInput, event.key);
    }
  };

  const handleAddSheet = async () => {
    const nextNum = sheets.length + 1;
    const nextId = `sheet-${nextNum}-${Date.now().toString(36)}`;
    await applyOps([{ type: "sheet.add", sheetId: nextId, name: `Sheet${nextNum}` }]);
    setActiveSheetId(nextId);
    setActiveCoord({ col: 0, row: 0 });
    setSelectionAnchor({ col: 0, row: 0 });
  };

  const handleDeleteSheet = async (sheetId: string) => {
    if (sheets.length <= 1) return;
    await applyOps([{ type: "sheet.delete", sheetId }]);
    const remaining = sheets.find((s) => s.id !== sheetId);
    if (remaining) setActiveSheetId(remaining.id);
  };

  const handleInsertChart = async () => {
    if (!activeSheet) return;
    const series: Array<{ label: string; value: number }> = [];
    const hasMultiRowSel = selectionBounds.maxRow > selectionBounds.minRow;
    const startRow = hasMultiRowSel ? selectionBounds.minRow + 1 : 1;
    const endRow = hasMultiRowSel ? selectionBounds.maxRow + 1 : Math.max(DEFAULT_ROWS, usedRange.maxRow + 1);
    const labelCol = hasMultiRowSel ? columnIndexToLetters(selectionBounds.minCol) : "A";
    const valueCol = hasMultiRowSel
      ? columnIndexToLetters(Math.min(selectionBounds.maxCol, selectionBounds.minCol + 1))
      : "B";

    for (let r = startRow; r <= endRow; r += 1) {
      const labelCell = activeSheet.cells[`${labelCol}${r}`];
      const valCell = activeSheet.cells[`${valueCol}${r}`] ?? activeSheet.cells[`${labelCol}${r}`];
      const numeric = Number(valCell?.computed ?? valCell?.value);
      if (Number.isFinite(numeric)) {
        series.push({
          label: String(labelCell?.computed ?? labelCell?.value ?? `R${r}`),
          value: numeric,
        });
      }
    }
    await applyOps([
      {
        type: "chart.upsert",
        sheetId: activeSheet.id,
        chart: {
          type: chartType,
          title: chartTitle.trim() || `${chartType.toUpperCase()} Chart`,
          dataRange: `${labelCol}${startRow}:${valueCol}${endRow}`,
          series,
        },
      },
    ]);
    setChartTitle("");
  };

  const handleInsertObject = async (kind: "textbox" | "checkbox") => {
    if (!activeSheet) return;
    await applyOps([
      {
        type: "object.upsert",
        sheetId: activeSheet.id,
        object: kind === "textbox"
          ? { kind: "textbox", text: isEn ? "Note" : "批注文本" }
          : { kind: "checkbox", label: isEn ? "Reviewed" : "已复核", checked: false, linkedCell: selectedCell },
      },
    ]);
  };

  const handleSave = async (): Promise<boolean> => {
    if (!snapshot || saving) return false;
    if (inlineEditRef.current) {
      await commitInlineEdit();
    }
    setSaving(true);
    setSaveError("");
    const run = (async (): Promise<boolean> => {
      try {
        const pending = commitFormulaDraft();
        if (pending && !await pending) return false;
        const targetPath = snapshotRef.current?.filePath || filePath || null;
        let expectedRevision: number | undefined;
        if (!targetPath && isDesktop() && typeof desktop()?.saveFile === "function") {
          const exported = await artifactSessionClient.exportSession(snapshot.sessionId, "xlsx");
          expectedRevision = exported.revision;
          const blob = base64ToBlob(exported.dataBase64, exported.mimeType);
          const safeName = (snapshot.title || "workbook").replace(/[^\w.-]+/g, "_").replace(/\.(xlsx|csv|tsv|json)$/i, "");
          const wrote = await saveBlobFile(blob, `${safeName}.xlsx`);
          if (!wrote) {
            setSaveError(isEn ? "Save cancelled. Unsaved changes remain in this workbook." : "已取消保存，未保存更改仍保留。");
            return false;
          }
        }
        const saved = await artifactSessionClient.markSaved(snapshot.sessionId, {
          expectedRevision,
          requireFileWrite: Boolean(targetPath && workspaceRoot),
        });
        // A save can finish after another edit or after switching documents.
        const current = snapshotRef.current;
        if (current?.sessionId !== saved.sessionId || current.revision > saved.revision) return false;
        if (saved.state) {
          acceptSnapshot(saved as WorkbookSnapshot);
        } else if (current.revision < saved.revision) {
          // The host acknowledges a save without sending its cell data.
          const latest = await refreshSnapshot(saved.sessionId, saved.revision);
          if (latest?.revision !== saved.revision || snapshotRef.current?.sessionId !== saved.sessionId
            || snapshotRef.current.revision > saved.revision) return false;
        } else {
          setSnapshot(prev => prev?.sessionId === saved.sessionId && prev.revision === saved.revision
            ? mergeWorkbookSnapshot(prev, { ...saved, state: prev.state })
            : prev);
        }
        setSaveError("");
        pushToast(
          targetPath
            ? (isEn ? "Workbook saved to file" : "工作簿已保存到文件")
            : (isEn ? "Workbook marked saved" : "工作簿已保存"),
          "success",
          1600,
        );
        return true;
      } catch (err) {
        const detail = err instanceof Error ? err.message : String(err);
        const message = isEn
          ? `Changes may not be written to this file. Keep this workbook open and try again. (${detail})`
          : `更改可能尚未写入工作簿文件，请保持此窗口打开并重试。（${detail}）`;
        setSaveError(message);
        pushToast(message, "error", 4500);
        return false;
      } finally {
        setSaving(false);
        savePromiseRef.current = null;
      }
    })();
    savePromiseRef.current = run;
    return run;
  };

  const handleRetrySync = async () => {
    if (!snapshot) return;
    const { sessionId } = snapshot;
    try {
      const synced = await artifactSessionClient.retrySync<SpreadsheetArtifactState>(sessionId);
      acceptSnapshot(synced);
      if (snapshotRef.current?.sessionId !== sessionId) return;
      pushToast(isEn ? "Sync refreshed" : "已重新同步工作簿会话", "info", 1600);
    } catch (err) {
      if (snapshotRef.current?.sessionId !== sessionId) return;
      pushToast(err instanceof Error ? err.message : String(err), "error");
    }
  };

  const handleExportXlsx = async () => {
    if (!snapshot) return;
    try {
      const pending = commitFormulaDraft();
      if (pending && !await pending) return;
      const exported = await artifactSessionClient.exportSession(snapshot.sessionId, "xlsx");
      const blob = base64ToBlob(exported.dataBase64, exported.mimeType);
      const ext = exported.format === "xlsx" ? "xlsx" : "json";
      const safeName = (snapshot.title || "workbook").replace(/[^\w.-]+/g, "_").replace(/\.(xlsx|csv|tsv|json)$/i, "");
      const saved = await saveBlobFile(blob, `${safeName}.${ext}`);
      if (saved) {
        pushToast(isEn ? `Exported ${safeName}.${ext}` : `已导出 ${safeName}.${ext}`, "success", 1800);
      }
    } catch (err) {
      pushToast(err instanceof Error ? err.message : String(err), "error");
    }
  };

  const handleExportDelimited = async () => {
    if (!activeSheet || !snapshot) return;
    try {
      const pending = commitFormulaDraft();
      if (pending && !await pending) return;
      const ext = effectiveDelimiter === "\t" ? "tsv" : "csv";
      const exported = await artifactSessionClient.exportSession(snapshot.sessionId, ext, activeSheet.id);
      const blob = base64ToBlob(exported.dataBase64, exported.mimeType);
      const safeName = `${snapshot.title || "workbook"}-${activeSheet.name}`.replace(/[^\w.-]+/g, "_");
      const saved = await saveBlobFile(blob, `${safeName}.${ext}`);
      if (saved) {
        pushToast(isEn ? `Exported ${safeName}.${ext}` : `已导出 ${safeName}.${ext}`, "success", 1800);
      }
    } catch (err) {
      pushToast(err instanceof Error ? err.message : String(err), "error");
    }
  };

  const handleClose = async () => {
    if (savePromiseRef.current) {
      await savePromiseRef.current;
    }
    const pending = commitFormulaDraft();
    if (pending) await pending;
    if (pending || formulaEditRef.current || snapshotRef.current?.dirty) {
      const confirmed = await showConfirm({
        title: isEn ? "Unsaved workbook changes" : "工作簿存在未保存更改",
        message: isEn
          ? "Close this workbook without saving the latest changes?"
          : "确定在不保存最新更改的情况下关闭此工作簿吗？",
        confirmLabel: isEn ? "Discard & close" : "放弃并关闭",
        cancelLabel: isEn ? "Keep editing" : "继续编辑",
      });
      if (!confirmed) return;
    }
    const owned = ownedSessionIdRef.current;
    ownedSessionIdRef.current = null;
    if (owned) {
      await artifactSessionClient.close(owned).catch(() => {});
    }
    onClose();
  };
  handleCloseRef.current = handleClose;

  const renderDialog = (body: React.ReactNode) => (
    <div
      ref={dialogRef}
      tabIndex={-1}
      className="mc-art-editor-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={isEn ? "Workbook Editor" : "电子表格编辑器"}
      data-testid="workbook-editor"
    >
      {body}
    </div>
  );
  const closeButton = (
    <button
      type="button"
      className="mc-art-btn"
      aria-label={isEn ? "Close workbook editor" : "关闭电子表格编辑器"}
      onClick={() => void handleClose()}
    >
      <X size={14} aria-hidden="true" />
    </button>
  );
  if (loading || error) {
    return renderDialog(
      <>
        <div className="mc-art-editor-topbar">
          <div className="mc-art-editor-title-group">
            <Table2 size={16} aria-hidden="true" />
            <h2 className="mc-art-editor-title">{title || (isEn ? "Workbook" : "电子表格")}</h2>
          </div>
          <div className="mc-art-editor-actions">{closeButton}</div>
        </div>
        {loading ? (
          <div className="mc-wtabs-empty">{isEn ? "Loading workbook…" : "正在加载工作簿…"}</div>
        ) : (
          <div className="mc-wtabs-empty" role="alert">{error}</div>
        )}
      </>
    );
  }

  return renderDialog(
    <>
      <div className="mc-art-editor-topbar">
        <div className="mc-art-editor-title-group">
          <Table2 size={16} aria-hidden="true" />
          <h2 className="mc-art-editor-title">{snapshot?.title || title || (isEn ? "Workbook" : "电子表格")}</h2>
          <span
            className="mc-art-editor-badge"
            data-tone={snapshot?.paused ? "paused" : dirty ? "dirty" : "synced"}
            data-testid="workbook-sync-state"
          >
            {snapshot?.paused
              ? (isEn ? "Paused" : "同步暂停")
              : dirty && snapshot
                ? (isEn ? `Unsaved · rev ${snapshot.revision}` : `未保存 · 修订 ${snapshot.revision}`)
                : (isEn ? `Synced · rev ${snapshot?.revision ?? 0}` : `已同步 · 修订 ${snapshot?.revision ?? 0}`)}
          </span>
          <span className="mc-art-editor-badge">
            {sessionMode === "desktop-host"
              ? (isEn ? "Artifact Host" : "桌面宿主会话")
              : (isEn ? "Local Browser Session" : "本地浏览器会话")}
          </span>
          <span className="mc-art-editor-badge" data-testid="workbook-grid-dimensions">
            {`${columnIndexToLetters(totalCols - 1)}${totalRows}`}
          </span>
        </div>

        <div className="mc-art-editor-actions">
          {filePath && desktop()?.revealPath && (
            <button
              type="button"
              className="mc-art-btn"
              onClick={() => void desktop()?.revealPath?.(filePath)}
            >
              <FolderOpen size={13} aria-hidden="true" />
              {isEn ? "Show in folder" : "在文件夹中显示"}
            </button>
          )}
          <button type="button" className="mc-art-btn" onClick={() => void handleRetrySync()}>
            <RefreshCw size={13} aria-hidden="true" />
            {isEn ? "Retry Sync" : "重试同步"}
          </button>
          <button type="button" className="mc-art-btn" onClick={() => void handleExportDelimited()}>
            <Download size={13} aria-hidden="true" />
            {effectiveDelimiter === "\t" ? "TSV" : "CSV"}
          </button>
          <button type="button" className="mc-art-btn" onClick={() => void handleExportXlsx()}>
            <Download size={13} aria-hidden="true" />
            XLSX
          </button>
          <button
            type="button"
            className="mc-art-btn mc-art-btn-primary"
            disabled={saving}
            onClick={() => void handleSave()}
          >
            <Save size={13} aria-hidden="true" />
            {saving ? (isEn ? "Saving…" : "保存中…") : (isEn ? "Save" : "保存")}
          </button>
          {closeButton}
        </div>
      </div>

      {saveError && (
        <div className="mc-wb-save-error" role="alert" data-testid="workbook-save-error">
          <span>{saveError}</span>
          <button type="button" className="mc-art-btn" onClick={() => void handleSave()}>
            {isEn ? "Retry Save" : "重试保存"}
          </button>
        </div>
      )}

      <div className="mc-wb-toolbar">
        <button
          type="button"
          className="mc-art-btn"
          data-active={selectedCellRecord?.style?.bold ? "true" : undefined}
          onClick={() => void updateCellStyle({ bold: !selectedCellRecord?.style?.bold })}
        >
          <strong>B</strong>
        </button>
        <button
          type="button"
          className="mc-art-btn"
          data-active={selectedCellRecord?.style?.italic ? "true" : undefined}
          onClick={() => void updateCellStyle({ italic: !selectedCellRecord?.style?.italic })}
        >
          <em>I</em>
        </button>
        <select
          className="mc-art-select"
          aria-label={isEn ? "Alignment" : "对齐方式"}
          value={selectedCellRecord?.style?.align || "left"}
          onChange={(e) => void updateCellStyle({ align: e.target.value })}
        >
          <option value="left">{isEn ? "Align Left" : "左对齐"}</option>
          <option value="center">{isEn ? "Align Center" : "居中"}</option>
          <option value="right">{isEn ? "Align Right" : "右对齐"}</option>
        </select>
        <select
          className="mc-art-select"
          aria-label={isEn ? "Number format" : "数字格式"}
          value={selectedCellRecord?.style?.numberFormat || "general"}
          onChange={(e) => void updateCellStyle({ numberFormat: e.target.value })}
        >
          <option value="general">{isEn ? "General" : "常规"}</option>
          <option value="currency">{isEn ? "Currency ($)" : "货币 ($)"}</option>
          <option value="percent">{isEn ? "Percent (%)" : "百分比 (%)"}</option>
        </select>
        <button type="button" className="mc-art-btn" onClick={() => void handleInsertObject("textbox")}>
          {isEn ? "+ Textbox" : "+ 文本框"}
        </button>
        <button type="button" className="mc-art-btn" onClick={() => void handleInsertObject("checkbox")}>
          {isEn ? "+ Checkbox" : "+ 复选框"}
        </button>
        <button
          type="button"
          className="mc-art-btn"
          onClick={() => setExpandedCols((c) => Math.min(MAX_GRID_COLS, c + 10))}
          disabled={totalCols >= MAX_GRID_COLS}
        >
          {isEn ? "+10 Cols" : "+10 列"}
        </button>
        <button
          type="button"
          className="mc-art-btn"
          onClick={() => setExpandedRows((r) => Math.min(maxAllowedRows, r + 50))}
          disabled={totalRows >= maxAllowedRows}
        >
          {isEn ? "+50 Rows" : "+50 行"}
        </button>
        {statusMessage && <span className="mc-art-editor-badge" data-tone="paused">{statusMessage}</span>}
      </div>

      <form
        className="mc-wb-formula-bar"
        onSubmit={(event) => {
          event.preventDefault();
          void commitFormulaDraft();
        }}
      >
        <input
          type="text"
          className="mc-wb-cell-ref"
          data-testid="workbook-selected-cell"
          aria-label={isEn ? "Cell address" : "单元格地址"}
          value={addressDraft}
          onChange={(event) => setAddressDraft(event.target.value)}
          onBlur={handleAddressJump}
          onKeyDown={(event) => {
            if (isImeComposingEvent(event)) {
              if (event.key === "Escape" || event.key === "Enter") event.stopPropagation();
              return;
            }
            if (event.defaultPrevented) return;
            if (event.key === "Enter") {
              event.preventDefault();
              event.stopPropagation();
              handleAddressJump();
            } else if (event.key === "Escape") {
              event.preventDefault();
              event.stopPropagation();
              setAddressDraft(formatSelectionAddress(selectionAnchor, activeCoord));
            }
          }}
        />
        <input
          type="text"
          className="mc-wb-formula-input"
          aria-label={isEn ? "Formula or cell value" : "公式或单元格内容"}
          placeholder={isEn ? "Enter value or formula, e.g. =SUM(A1:A5)" : "输入数值或公式，例如 =SUM(A1:A5)"}
          value={formulaInput}
          onChange={(event) => updateFormulaDraft(event.target.value === cellInput ? null : event.target.value)}
          onBlur={(event) => {
            if (event.relatedTarget && event.relatedTarget === inlineInputRef.current) return;
            void commitFormulaDraft();
          }}
          onKeyDown={(event) => {
            if (isImeComposingEvent(event)) {
              if (event.key === "Escape") event.stopPropagation();
              return;
            }
            if (event.defaultPrevented) return;
            if (event.key === "Escape") {
              event.preventDefault();
              event.stopPropagation();
              updateFormulaDraft(null);
              if (!hasOtherActiveFocusTrap(dialogRef.current)) {
                gridWrapRef.current?.focus({ preventScroll: true });
              }
            }
          }}
        />
        <button type="submit" className="mc-art-btn">
          {isEn ? "Apply" : "应用"}
        </button>
      </form>

        <div className="mc-wb-workspace">
          <div
            ref={gridWrapRef}
            className="mc-wb-grid-wrap"
            role="grid"
            tabIndex={0}
            aria-label={isEn ? "Spreadsheet grid" : "电子表格网格"}
            data-testid="workbook-grid"
            onKeyDown={handleGridKeyDown}
            onScroll={(event) => {
              if (totalRows > VIRTUAL_ROW_THRESHOLD) {
                setScrollTop(event.currentTarget.scrollTop);
              }
            }}
          >
            <table className="mc-wb-table">
              <thead>
                <tr>
                  <th className="mc-wb-row-header">#</th>
                  {cols.map((col) => (
                    <th key={col}>{col}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {rowWindow.topSpacerPx > 0 && (
                  <tr aria-hidden="true" style={{ height: rowWindow.topSpacerPx }}>
                    <td colSpan={cols.length + 1} style={{ padding: 0, border: "none" }} />
                  </tr>
                )}
                {visibleRowNumbers.map((rowNum) => {
                  const rowIdx = rowNum - 1;
                  return (
                    <tr key={rowNum} data-row-number={rowNum}>
                      <td className="mc-wb-row-header">{rowNum}</td>
                      {cols.map((col, colIdx) => {
                        const ref = `${col}${rowNum}`;
                        const cell = activeSheet?.cells?.[ref];
                        const style = cell?.style;
                        const isSelected = selectedCell === ref;
                        const inSelection =
                          colIdx >= selectionBounds.minCol
                          && colIdx <= selectionBounds.maxCol
                          && rowIdx >= selectionBounds.minRow
                          && rowIdx <= selectionBounds.maxRow;
                        const isEditingThis = inlineEdit?.ref === ref
                          && inlineEdit.sheetId === activeSheet?.id && inlineEdit.sessionId === snapshot?.sessionId;
                        return (
                          <td
                            key={ref}
                            role="gridcell"
                            className="mc-wb-cell"
                            data-cell-ref={ref}
                            data-selected={isSelected ? "true" : undefined}
                            data-in-selection={inSelection && !isSelected ? "true" : undefined}
                            aria-selected={inSelection}
                            style={{
                              fontWeight: style?.bold ? 700 : undefined,
                              fontStyle: style?.italic ? "italic" : undefined,
                              textAlign: style?.align,
                              color: style?.color,
                              background: style?.background,
                            }}
                            onMouseDown={(event) => {
                              if (event.button !== 0) return;
                              if (inlineEditRef.current && inlineEditRef.current.ref !== ref) {
                                void commitInlineEdit();
                              }
                              setIsPointerSelecting(true);
                              selectCoord({ col: colIdx, row: rowIdx }, { extendSelection: event.shiftKey, focusGrid: !isEditingThis });
                            }}
                            onMouseEnter={() => {
                              if (!isPointerSelecting) return;
                              selectCoord({ col: colIdx, row: rowIdx }, { extendSelection: true });
                            }}
                            onClick={(event) => {
                              selectCoord({ col: colIdx, row: rowIdx }, { extendSelection: event.shiftKey });
                            }}
                            onDoubleClick={() => {
                              if (isEditingThis) return;
                              const currentRaw = cell?.formula ?? getExactNumericText(cell) ?? (cell?.value != null ? String(cell.value) : "");
                              startInlineEdit(ref, currentRaw);
                            }}
                          >
                            {isEditingThis ? (
                              <input
                                ref={inlineInputRef}
                                type="text"
                                className="mc-wb-inline-input"
                                aria-label={isEn ? `Edit cell ${ref}` : `编辑单元格 ${ref}`}
                                value={inlineEdit.value}
                                onChange={(e) => {
                                  const edit = inlineEditRef.current;
                                  if (edit) updateInlineEdit({ ...edit, value: e.target.value });
                                }}
                                onBlur={() => void commitInlineEdit()}
                                onKeyDown={(e) => {
                                  e.stopPropagation();
                                  if (isImeComposingEvent(e) || e.defaultPrevented) return;
                                  if (e.key === "Enter") {
                                    e.preventDefault();
                                    void commitInlineEdit().then(() => {
                                      selectCoord({ col: colIdx, row: rowIdx + (e.shiftKey ? -1 : 1) }, { focusGrid: true });
                                    });
                                  } else if (e.key === "Tab") {
                                    e.preventDefault();
                                    void commitInlineEdit().then(() => {
                                      selectCoord({ col: colIdx + (e.shiftKey ? -1 : 1), row: rowIdx }, { focusGrid: true });
                                    });
                                  } else if (e.key === "Escape") {
                                    e.preventDefault();
                                    updateInlineEdit(null);
                                    if (!hasOtherActiveFocusTrap(dialogRef.current)) {
                                      gridWrapRef.current?.focus({ preventScroll: true });
                                    }
                                  }
                                }}
                              />
                            ) : (
                              formatCellDisplay(cell)
                            )}
                          </td>
                        );
                      })}
                    </tr>
                  );
                })}
                {rowWindow.bottomSpacerPx > 0 && (
                  <tr aria-hidden="true" style={{ height: rowWindow.bottomSpacerPx }}>
                    <td colSpan={cols.length + 1} style={{ padding: 0, border: "none" }} />
                  </tr>
                )}
              </tbody>
            </table>
          </div>

          <aside className="mc-wb-side" aria-label={isEn ? "Charts & Objects" : "图表与对象"}>
            <div className="mc-wb-panel-card">
              <div className="mc-wb-panel-title">
                <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                  <BarChart3 size={14} aria-hidden="true" />
                  {isEn ? "Insert Chart (10 types)" : "插入图表（10 种类型）"}
                </span>
              </div>
              <div style={{ display: "flex", gap: 6 }}>
                <select
                  className="mc-art-select"
                  aria-label={isEn ? "Chart type" : "图表类型"}
                  value={chartType}
                  onChange={(e) => setChartType(e.target.value as ArtifactChartType)}
                >
                  {SUPPORTED_ARTIFACT_CHART_TYPES.map((ct) => (
                    <option key={ct} value={ct}>{ct}</option>
                  ))}
                </select>
                <input
                  type="text"
                  className="mc-art-input"
                  style={{ flex: 1, minWidth: 0 }}
                  placeholder={isEn ? "Chart title" : "图表标题"}
                  value={chartTitle}
                  onChange={(e) => setChartTitle(e.target.value)}
                />
                <button type="button" className="mc-art-btn" onClick={() => void handleInsertChart()}>
                  <Plus size={13} aria-hidden="true" />
                </button>
              </div>
              {(activeSheet?.charts ?? []).map((chart) => (
                <div key={chart.id} className="mc-wb-chart-card" data-testid={`workbook-chart-${chart.type}`}>
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 4 }}>
                    <strong style={{ fontSize: 12 }}>{chart.title || chart.type}</strong>
                    <button
                      type="button"
                      className="mc-art-btn"
                      aria-label={isEn ? "Delete chart" : "删除图表"}
                      onClick={() => void applyOps([{ type: "chart.delete", sheetId: activeSheet!.id, chartId: chart.id }])}
                    >
                      <Trash2 size={12} aria-hidden="true" />
                    </button>
                  </div>
                  <ArtifactChartSvg type={chart.type} title={chart.title} series={chart.series} width={310} height={160} />
                </div>
              ))}
            </div>

            {(activeSheet?.objects?.length ?? 0) > 0 && (
              <div className="mc-wb-panel-card">
                <div className="mc-wb-panel-title">{isEn ? "Sheet Objects" : "工作表对象"}</div>
                {activeSheet!.objects.map((obj) => (
                  <div key={obj.id} style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 6, fontSize: 12 }}>
                    {obj.kind === "checkbox" ? (
                      <label style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                        <input
                          type="checkbox"
                          checked={Boolean(obj.checked)}
                          onChange={(e) =>
                            void applyOps([{
                              type: "object.upsert",
                              sheetId: activeSheet!.id,
                              object: { ...obj, checked: e.target.checked },
                            }])
                          }
                        />
                        <span>{obj.label || "Checkbox"}</span>
                      </label>
                    ) : (
                      <span>{obj.text || obj.alt || obj.kind}</span>
                    )}
                    <button
                      type="button"
                      className="mc-art-btn"
                      onClick={() => void applyOps([{ type: "object.delete", sheetId: activeSheet!.id, objectId: obj.id }])}
                    >
                      <Trash2 size={12} aria-hidden="true" />
                    </button>
                  </div>
                ))}
              </div>
            )}
          </aside>
        </div>

      <div className="mc-wb-sheet-tabs" role="tablist" aria-label={isEn ? "Worksheets" : "工作表"}>
        {sheets.map((sheet) => (
          <div key={sheet.id} style={{ display: "inline-flex", alignItems: "center", gap: 2 }}>
            <button
              type="button"
              role="tab"
              aria-selected={activeSheet?.id === sheet.id}
              data-active={activeSheet?.id === sheet.id ? "true" : undefined}
              className="mc-wb-sheet-tab"
              onClick={() => {
                setActiveSheetId(sheet.id);
                setActiveCoord({ col: 0, row: 0 });
                setSelectionAnchor({ col: 0, row: 0 });
                updateInlineEdit(null);
              }}
            >
              {sheet.name}
            </button>
            {sheets.length > 1 && (
              <button
                type="button"
                className="mc-art-btn"
                aria-label={isEn ? `Delete ${sheet.name}` : `删除 ${sheet.name}`}
                onClick={() => void handleDeleteSheet(sheet.id)}
              >
                <X size={11} aria-hidden="true" />
              </button>
            )}
          </div>
        ))}
        <button type="button" className="mc-art-btn" onClick={() => void handleAddSheet()}>
          <Plus size={13} aria-hidden="true" />
          {isEn ? "Add sheet" : "新建工作表"}
        </button>
      </div>
    </>
  );
}
