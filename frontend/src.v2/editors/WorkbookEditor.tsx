import { useEffect, useMemo, useRef, useState } from "react";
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
import { useI18n } from "../i18n";
import {
  desktop,
  type ArtifactChartType,
  type ArtifactSessionSnapshot,
  type SpreadsheetArtifactState,
  type SpreadsheetCellRecord,
} from "../desktop/runtime";
import {
  artifactSessionClient,
  buildInitialSpreadsheetFromCsv,
  columnIndexToLetters,
  exportSheetToCsv,
  SUPPORTED_ARTIFACT_CHART_TYPES,
} from "../lib/artifact-session-client";
import { saveBlobFile } from "../lib/save-blob";
import { showConfirm } from "../overlays/DialogService";
import { pushToast } from "../overlays/ToastContainer";
import { ArtifactChartSvg } from "./ArtifactChartSvg";
import "./WorkbookEditor.css";

export interface WorkbookEditorProps {
  sessionId?: string | null;
  filePath?: string | null;
  title?: string;
  initialCsvContent?: string;
  onClose: () => void;
}

const DEFAULT_COLS = 10;
const DEFAULT_ROWS = 20;

function base64ToBlob(base64: string, mimeType: string): Blob {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new Blob([bytes], { type: mimeType });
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
  return String(val);
}

export function WorkbookEditor({
  sessionId: initialSessionId,
  filePath,
  title,
  initialCsvContent,
  onClose,
}: WorkbookEditorProps) {
  const { locale } = useI18n();
  const isEn = locale === "en-US";
  const [snapshot, setSnapshot] = useState<ArtifactSessionSnapshot<SpreadsheetArtifactState> | null>(null);
  const [sessionMode, setSessionMode] = useState<"desktop-host" | "local-browser">("local-browser");
  const [activeSheetId, setActiveSheetId] = useState<string>("sheet-1");
  const [selectedCell, setSelectedCell] = useState<string>("A1");
  const [formulaDraft, setFormulaDraft] = useState<string>("");
  const [chartType, setChartType] = useState<ArtifactChartType>("bar");
  const [chartTitle, setChartTitle] = useState<string>("");
  const [statusMessage, setStatusMessage] = useState<string>("");
  const [loading, setLoading] = useState<boolean>(true);
  const [error, setError] = useState<string>("");
  const ownedSessionIdRef = useRef<string | null>(null);
  const currentRevisionRef = useRef<number>(-1);
  const refreshSeqRef = useRef<number>(0);

  useEffect(() => {
    currentRevisionRef.current = snapshot?.revision ?? -1;
  }, [snapshot?.revision]);

  useEffect(() => () => {
    const owned = ownedSessionIdRef.current;
    ownedSessionIdRef.current = null;
    if (owned) {
      void artifactSessionClient.close(owned).catch(() => {});
    }
  }, []);

  useEffect(() => {
    let active = true;
    const init = async () => {
      setLoading(true);
      setError("");
      try {
        if (initialSessionId) {
          const existing = await artifactSessionClient.get<SpreadsheetArtifactState>(initialSessionId);
          if (existing && active) {
            setSnapshot(existing);
            setSessionMode(artifactSessionClient.hasDesktopHost() ? "desktop-host" : "local-browser");
            setActiveSheetId(existing.state?.activeSheetId || existing.state?.sheets?.[0]?.id || "sheet-1");
            setLoading(false);
            return;
          }
        }
        const initialState = initialCsvContent
          ? buildInitialSpreadsheetFromCsv(initialCsvContent)
          : undefined;
        const handle = await artifactSessionClient.create<SpreadsheetArtifactState>({
          sessionId: initialSessionId ?? null,
          artifactType: "spreadsheet",
          title: title || filePath?.split(/[/\\]/).pop() || (isEn ? "Untitled Workbook" : "未命名工作簿"),
          filePath: filePath ?? null,
          initialState,
        });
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
  }, [filePath, initialCsvContent, initialSessionId, isEn, title]);

  useEffect(() => {
    if (!snapshot?.sessionId) return;
    const sid = snapshot.sessionId;
    let alive = true;
    const unsub = artifactSessionClient.onEvent((event) => {
      if (event.sessionId !== sid) return;
      if (event.snapshot && event.snapshot.artifactType === "spreadsheet") {
        setSnapshot(event.snapshot as ArtifactSessionSnapshot<SpreadsheetArtifactState>);
      } else if (
        event.event === "session.patched"
        && (event.revision === undefined || event.revision > currentRevisionRef.current)
      ) {
        const seq = ++refreshSeqRef.current;
        void artifactSessionClient.get<SpreadsheetArtifactState>(sid).then((latest) => {
          if (!alive || seq !== refreshSeqRef.current || !latest) return;
          if (latest.revision >= currentRevisionRef.current) {
            setSnapshot(latest);
          }
        }).catch(() => {});
      } else if (event.event === "session.paused") {
        setSnapshot((prev) => prev ? { ...prev, paused: true, pauseReason: event.reason || prev.pauseReason, syncState: "paused" } : prev);
      } else if (event.event === "session.saved") {
        setSnapshot((prev) => prev ? { ...prev, dirty: false, syncState: "synced" } : prev);
      }
    });
    return () => {
      alive = false;
      unsub();
    };
  }, [snapshot?.sessionId]);

  const sheets = snapshot?.state?.sheets ?? [];
  const activeSheet = useMemo(
    () => sheets.find((s) => s.id === activeSheetId) || sheets[0] || null,
    [activeSheetId, sheets],
  );
  const selectedCellRecord = activeSheet?.cells?.[selectedCell];

  useEffect(() => {
    setFormulaDraft(selectedCellRecord?.formula ?? (selectedCellRecord?.value != null ? String(selectedCellRecord.value) : ""));
  }, [selectedCell, selectedCellRecord?.formula, selectedCellRecord?.value]);

  const applyOps = async (ops: Array<Record<string, unknown> & { type: string }>) => {
    if (!snapshot) return;
    try {
      const res = await artifactSessionClient.applyOps<SpreadsheetArtifactState>(snapshot.sessionId, ops);
      setSnapshot(res.snapshot);
      setStatusMessage("");
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setStatusMessage(msg);
      pushToast(msg, "error");
    }
  };

  const commitCellValue = async (cellRef: string, rawInput: string) => {
    if (!activeSheet) return;
    const trimmed = rawInput.trim();
    if (!trimmed) {
      await applyOps([{ type: "cell.clear", sheetId: activeSheet.id, cell: cellRef }]);
      return;
    }
    if (trimmed.startsWith("=")) {
      await applyOps([{ type: "cell.set", sheetId: activeSheet.id, cell: cellRef, formula: trimmed }]);
      return;
    }
    const asNumber = Number(trimmed);
    const value = Number.isFinite(asNumber) && trimmed !== "" ? asNumber : rawInput;
    await applyOps([{ type: "cell.set", sheetId: activeSheet.id, cell: cellRef, value }]);
  };

  const updateCellStyle = async (stylePatch: Record<string, unknown>) => {
    if (!activeSheet) return;
    await applyOps([{ type: "cell.style", sheetId: activeSheet.id, cell: selectedCell, style: stylePatch }]);
  };

  const handleAddSheet = async () => {
    const nextNum = sheets.length + 1;
    const nextId = `sheet-${nextNum}-${Date.now().toString(36)}`;
    await applyOps([{ type: "sheet.add", sheetId: nextId, name: `Sheet${nextNum}` }]);
    setActiveSheetId(nextId);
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
    for (let r = 1; r <= DEFAULT_ROWS; r += 1) {
      const labelCell = activeSheet.cells[`A${r}`];
      const valCell = activeSheet.cells[`B${r}`] ?? activeSheet.cells[`A${r}`];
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
          dataRange: "A1:B10",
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

  const handleSave = async () => {
    if (!snapshot) return;
    try {
      const saved = await artifactSessionClient.markSaved(snapshot.sessionId);
      setSnapshot((prev) => prev ? { ...prev, ...saved, state: prev.state } : prev);
      pushToast(isEn ? "Workbook marked saved" : "工作簿已标记为已保存", "success", 1600);
    } catch (err) {
      pushToast(err instanceof Error ? err.message : String(err), "error");
    }
  };

  const handleRetrySync = async () => {
    if (!snapshot) return;
    try {
      const synced = await artifactSessionClient.retrySync<SpreadsheetArtifactState>(snapshot.sessionId);
      setSnapshot(synced);
      pushToast(isEn ? "Sync refreshed" : "已重新同步工作簿会话", "info", 1600);
    } catch (err) {
      pushToast(err instanceof Error ? err.message : String(err), "error");
    }
  };

  const handleExportXlsx = async () => {
    if (!snapshot) return;
    try {
      const exported = await artifactSessionClient.exportSession(snapshot.sessionId, "xlsx");
      const blob = base64ToBlob(exported.dataBase64, exported.mimeType);
      const ext = exported.format === "xlsx" ? "xlsx" : "json";
      const safeName = (snapshot.title || "workbook").replace(/[^\w.-]+/g, "_").replace(/\.(xlsx|csv|json)$/i, "");
      await saveBlobFile(blob, `${safeName}.${ext}`);
      pushToast(isEn ? `Exported ${safeName}.${ext}` : `已导出 ${safeName}.${ext}`, "success", 1800);
    } catch (err) {
      pushToast(err instanceof Error ? err.message : String(err), "error");
    }
  };

  const handleExportCsv = async () => {
    if (!activeSheet || !snapshot) return;
    const csv = exportSheetToCsv(activeSheet);
    const safeName = `${snapshot.title || "workbook"}-${activeSheet.name}`.replace(/[^\w.-]+/g, "_");
    await saveBlobFile(new Blob([csv], { type: "text/csv;charset=utf-8" }), `${safeName}.csv`);
    pushToast(isEn ? `Exported ${safeName}.csv` : `已导出 ${safeName}.csv`, "success", 1800);
  };

  const handleClose = async () => {
    if (snapshot?.dirty) {
      const confirmed = await showConfirm({
        title: isEn ? "Unsaved workbook changes" : "工作簿存在未保存更改",
        message: isEn
          ? "Close this workbook without marking the latest revision as saved?"
          : "确定在不保存最新修订的情况下关闭此工作簿吗？",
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

  const cols = useMemo(() => Array.from({ length: DEFAULT_COLS }, (_, i) => columnIndexToLetters(i)), []);
  const rows = useMemo(() => Array.from({ length: DEFAULT_ROWS }, (_, i) => i + 1), []);

  return (
    <div
      className="mc-art-editor-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={isEn ? "Workbook Editor" : "电子表格编辑器"}
      data-testid="workbook-editor"
    >
      <div className="mc-art-editor-topbar">
        <div className="mc-art-editor-title-group">
          <Table2 size={16} aria-hidden="true" />
          <h2 className="mc-art-editor-title">{snapshot?.title || title || (isEn ? "Workbook" : "电子表格")}</h2>
          <span
            className="mc-art-editor-badge"
            data-tone={snapshot?.paused ? "paused" : snapshot?.dirty ? "dirty" : "synced"}
            data-testid="workbook-sync-state"
          >
            {snapshot?.paused
              ? (isEn ? "Paused" : "同步暂停")
              : snapshot?.dirty
                ? (isEn ? `Unsaved · rev ${snapshot.revision}` : `未保存 · 修订 ${snapshot.revision}`)
                : (isEn ? `Synced · rev ${snapshot?.revision ?? 0}` : `已同步 · 修订 ${snapshot?.revision ?? 0}`)}
          </span>
          <span className="mc-art-editor-badge">
            {sessionMode === "desktop-host"
              ? (isEn ? "Artifact Host" : "桌面宿主会话")
              : (isEn ? "Local Browser Session" : "本地浏览器会话")}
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
          <button type="button" className="mc-art-btn" onClick={() => void handleExportCsv()}>
            <Download size={13} aria-hidden="true" />
            CSV
          </button>
          <button type="button" className="mc-art-btn" onClick={() => void handleExportXlsx()}>
            <Download size={13} aria-hidden="true" />
            XLSX
          </button>
          <button type="button" className="mc-art-btn mc-art-btn-primary" onClick={() => void handleSave()}>
            <Save size={13} aria-hidden="true" />
            {isEn ? "Save" : "保存"}
          </button>
          <button
            type="button"
            className="mc-art-btn"
            aria-label={isEn ? "Close workbook editor" : "关闭电子表格编辑器"}
            onClick={() => void handleClose()}
          >
            <X size={14} aria-hidden="true" />
          </button>
        </div>
      </div>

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
        {statusMessage && <span className="mc-art-editor-badge" data-tone="paused">{statusMessage}</span>}
      </div>

      <form
        className="mc-wb-formula-bar"
        onSubmit={(event) => {
          event.preventDefault();
          void commitCellValue(selectedCell, formulaDraft);
        }}
      >
        <span className="mc-wb-cell-ref" data-testid="workbook-selected-cell">{selectedCell}</span>
        <input
          type="text"
          className="mc-wb-formula-input"
          aria-label={isEn ? "Formula or cell value" : "公式或单元格内容"}
          placeholder={isEn ? "Enter value or formula, e.g. =SUM(A1:A5)" : "输入数值或公式，例如 =SUM(A1:A5)"}
          value={formulaDraft}
          onChange={(event) => setFormulaDraft(event.target.value)}
        />
        <button type="submit" className="mc-art-btn">
          {isEn ? "Apply" : "应用"}
        </button>
      </form>

      {loading ? (
        <div className="mc-wtabs-empty">{isEn ? "Loading workbook…" : "正在加载工作簿…"}</div>
      ) : error ? (
        <div className="mc-wtabs-empty" role="alert">{error}</div>
      ) : (
        <div className="mc-wb-workspace">
          <div className="mc-wb-grid-wrap">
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
                {rows.map((rowNum) => (
                  <tr key={rowNum}>
                    <td className="mc-wb-row-header">{rowNum}</td>
                    {cols.map((col) => {
                      const ref = `${col}${rowNum}`;
                      const cell = activeSheet?.cells?.[ref];
                      const style = cell?.style;
                      return (
                        <td
                          key={ref}
                          className="mc-wb-cell"
                          data-cell-ref={ref}
                          data-selected={selectedCell === ref ? "true" : undefined}
                          style={{
                            fontWeight: style?.bold ? 700 : undefined,
                            fontStyle: style?.italic ? "italic" : undefined,
                            textAlign: style?.align,
                            color: style?.color,
                            background: style?.background,
                          }}
                          onClick={() => setSelectedCell(ref)}
                        >
                          {formatCellDisplay(cell)}
                        </td>
                      );
                    })}
                  </tr>
                ))}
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
      )}

      <div className="mc-wb-sheet-tabs" role="tablist" aria-label={isEn ? "Worksheets" : "工作表"}>
        {sheets.map((sheet) => (
          <div key={sheet.id} style={{ display: "inline-flex", alignItems: "center", gap: 2 }}>
            <button
              type="button"
              role="tab"
              aria-selected={activeSheet?.id === sheet.id}
              data-active={activeSheet?.id === sheet.id ? "true" : undefined}
              className="mc-wb-sheet-tab"
              onClick={() => setActiveSheetId(sheet.id)}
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
    </div>
  );
}
