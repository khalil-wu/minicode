import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import {
  Check,
  ChevronLeft,
  ChevronRight,
  Download,
  Layers,
  Move,
  Pause,
  Play,
  RotateCw,
  Send,
  Trash2,
  ZoomIn,
  ZoomOut,
} from "../../lib/icons";
import { useI18n } from "../../i18n";
import { saveBlobFile } from "../../lib/save-blob";
import { pushToast } from "../../overlays/ToastContainer";
import { convertImageBlobToPng, dataUrlToBlob } from "./image-preview-composer-bridge";
import type { ImagePreviewItem } from "./image-preview-state";
import {
  computeSpritesheetFrameRect,
  formatAxisRange,
  formatSpatialLayerAction,
  type AnimationVariantSupport,
  type SpatialLayerAction,
  type SpatialLayerActionKind,
} from "./image-playground-model";
import "./ImagePlayground.css";

export function ImagePlaygroundCanvasView({
  items,
  activeItemId,
  multiSelectMode,
  selectedIds,
  annotationsByItem,
  onToggleSelect,
  onUpdateAnnotation,
  onFocusItem,
  onSubmitBatch,
}: {
  items: ImagePreviewItem[];
  activeItemId: string;
  multiSelectMode: boolean;
  selectedIds: string[];
  annotationsByItem: Record<string, string>;
  onToggleSelect: (id: string) => void;
  onUpdateAnnotation: (id: string, note: string) => void;
  onFocusItem: (index: number) => void;
  onSubmitBatch: () => void;
}) {
  const { locale } = useI18n();
  const isEn = locale === "en-US";
  const [canvasZoom, setCanvasZoom] = useState(1);
  const [pan, setPan] = useState({ x: 0, y: 0 });
  const dragRef = useRef<{ pointerId: number; startX: number; startY: number; origX: number; origY: number } | null>(null);

  const handlePointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    if ((event.target as Element).closest("button, input, textarea, label")) return;
    dragRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      origX: pan.x,
      origY: pan.y,
    };
    event.currentTarget.setPointerCapture?.(event.pointerId);
  };

  const handlePointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    setPan({
      x: drag.origX + (event.clientX - drag.startX),
      y: drag.origY + (event.clientY - drag.startY),
    });
  };

  const handlePointerUp = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (dragRef.current?.pointerId === event.pointerId) {
      dragRef.current = null;
    }
  };

  const selectedCount = selectedIds.length;

  return (
    <div className="mc-playground-canvas-shell" data-testid="image-playground-canvas">
      <div className="mc-playground-canvas-controls">
        <span className="mc-playground-canvas-hint">
          {isEn ? "Drag canvas to pan · Zoom & arrange generated images" : "拖拽空白区域平移画布 · 缩放并多选对比图像"}
        </span>
        <div className="mc-playground-canvas-zoom">
          <button
            type="button"
            aria-label={isEn ? "Zoom out canvas" : "缩小画布"}
            onClick={() => setCanvasZoom((z) => Math.max(0.5, Number((z - 0.15).toFixed(2))))}
          >
            <ZoomOut size={14} aria-hidden="true" />
          </button>
          <span>{Math.round(canvasZoom * 100)}%</span>
          <button
            type="button"
            aria-label={isEn ? "Zoom in canvas" : "放大画布"}
            onClick={() => setCanvasZoom((z) => Math.min(2.2, Number((z + 0.15).toFixed(2))))}
          >
            <ZoomIn size={14} aria-hidden="true" />
          </button>
          <button
            type="button"
            onClick={() => {
              setCanvasZoom(1);
              setPan({ x: 0, y: 0 });
            }}
          >
            {isEn ? "Reset" : "重置"}
          </button>
        </div>
      </div>

      <div
        className="mc-playground-canvas-board"
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onPointerCancel={handlePointerUp}
      >
        <div
          className="mc-playground-canvas-grid"
          style={{ transform: `translate(${pan.x}px, ${pan.y}px) scale(${canvasZoom})` }}
        >
          {items.map((entry, idx) => {
            const checked = selectedIds.includes(entry.id);
            const label = entry.title || entry.alt || `Image ${idx + 1}`;
            return (
              <article
                key={entry.id}
                className="mc-playground-card"
                data-active={entry.id === activeItemId ? "true" : undefined}
                data-selected={checked ? "true" : undefined}
              >
                <div className="mc-playground-card-head">
                  {multiSelectMode && (
                    <label className="mc-playground-select-check">
                      <input
                        type="checkbox"
                        checked={checked}
                        aria-label={isEn ? `Select ${label}` : `选择图像 ${label}`}
                        onChange={() => onToggleSelect(entry.id)}
                      />
                      <span className="mc-playground-check-box" aria-hidden="true">
                        {checked && <Check size={11} />}
                      </span>
                    </label>
                  )}
                  <span className="mc-playground-card-title" title={label}>{label}</span>
                  <button
                    type="button"
                    className="mc-playground-focus-btn"
                    onClick={() => onFocusItem(idx)}
                  >
                    {isEn ? "Focus" : "专注"}
                  </button>
                </div>
                <div className="mc-playground-card-media" onClick={() => (multiSelectMode ? onToggleSelect(entry.id) : onFocusItem(idx))}>
                  <img src={entry.src} alt={label} draggable={false} />
                </div>
                {multiSelectMode && (
                  <div className="mc-playground-card-note">
                    <input
                      type="text"
                      aria-label={isEn ? `Batch annotation for ${label}` : `${label} 的批量批注`}
                      placeholder={isEn ? "Add edit note for this image…" : "为此图像添加批量编辑批注…"}
                      value={annotationsByItem[entry.id] ?? ""}
                      onChange={(event) => onUpdateAnnotation(entry.id, event.target.value)}
                    />
                  </div>
                )}
              </article>
            );
          })}
        </div>
      </div>

      {multiSelectMode && (
        <div className="mc-playground-batch-bar" data-testid="image-playground-batch-bar">
          <span>
            {isEn
              ? `${selectedCount} image(s) selected for batch edit`
              : `已选中 ${selectedCount} 张图像用于批量批注`}
          </span>
          <button
            type="button"
            className="mc-playground-primary-btn"
            disabled={selectedCount === 0}
            onClick={onSubmitBatch}
          >
            <Send size={13} aria-hidden="true" />
            <span>{isEn ? "Send batch prompt to composer" : "合并批注回填对话框"}</span>
          </button>
        </div>
      )}
    </div>
  );
}

export function ImageSpatialLayerPanel({
  imageId,
  imageTitle,
  actions,
  onAddAction,
  onRemoveAction,
  onSendToComposer,
}: {
  imageId: string;
  imageTitle: string;
  actions: SpatialLayerAction[];
  onAddAction: (action: SpatialLayerAction) => void;
  onRemoveAction: (id: string) => void;
  onSendToComposer: () => void;
}) {
  const { locale } = useI18n();
  const isEn = locale === "en-US";
  const [kind, setKind] = useState<SpatialLayerActionKind>("move");
  const [xStart, setXStart] = useState(20);
  const [xEnd, setXEnd] = useState(65);
  const [yStart, setYStart] = useState(20);
  const [yEnd, setYEnd] = useState(65);
  const [deltaX, setDeltaX] = useState(10);
  const [deltaY, setDeltaY] = useState(0);
  const [scaleFactor, setScaleFactor] = useState(1.25);
  const [rotationDeg, setRotationDeg] = useState(15);
  const [note, setNote] = useState("");

  const addAction = () => {
    const entry: SpatialLayerAction = {
      id: `layer-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      imageId,
      imageTitle,
      kind,
      region: {
        xStart: Math.min(xStart, xEnd) / 100,
        xEnd: Math.max(xStart, xEnd) / 100,
        yStart: Math.min(yStart, yEnd) / 100,
        yEnd: Math.max(yStart, yEnd) / 100,
      },
      ...(kind === "move" ? { deltaX: deltaX / 100, deltaY: deltaY / 100 } : {}),
      ...(kind === "scale" ? { scaleFactor } : {}),
      ...(kind === "rotate" ? { rotationDeg } : {}),
      ...(note.trim() ? { note: note.trim() } : {}),
    };
    onAddAction(entry);
    setNote("");
  };

  return (
    <aside className="mc-playground-layer-panel" aria-label={isEn ? "Spatial layer operations" : "空间图层操作"} data-testid="image-spatial-layer-panel">
      <div className="mc-playground-layer-header">
        <Layers size={14} aria-hidden="true" />
        <strong>{isEn ? "Spatial Layer Commands" : "空间图层操作"}</strong>
      </div>

      <div className="mc-playground-layer-kinds" role="radiogroup" aria-label={isEn ? "Layer command type" : "图层操作类型"}>
        {([
          ["move", isEn ? "Move" : "移动", <Move key="m" size={12} />],
          ["scale", isEn ? "Scale" : "缩放", <ZoomIn key="s" size={12} />],
          ["rotate", isEn ? "Rotate" : "旋转", <RotateCw key="r" size={12} />],
          ["delete", isEn ? "Delete" : "删除选区", <Trash2 key="d" size={12} />],
        ] as const).map(([id, label, icon]) => (
          <button
            key={id}
            type="button"
            role="radio"
            aria-checked={kind === id}
            className="mc-playground-kind-btn"
            data-active={kind === id ? "true" : undefined}
            onClick={() => setKind(id)}
          >
            {icon}
            <span>{label}</span>
          </button>
        ))}
      </div>

      <div className="mc-playground-axis-grid">
        <label>
          <span>X% Start</span>
          <input type="number" min={0} max={100} value={xStart} onChange={(e) => setXStart(Number(e.target.value))} />
        </label>
        <label>
          <span>X% End</span>
          <input type="number" min={0} max={100} value={xEnd} onChange={(e) => setXEnd(Number(e.target.value))} />
        </label>
        <label>
          <span>Y% Start</span>
          <input type="number" min={0} max={100} value={yStart} onChange={(e) => setYStart(Number(e.target.value))} />
        </label>
        <label>
          <span>Y% End</span>
          <input type="number" min={0} max={100} value={yEnd} onChange={(e) => setYEnd(Number(e.target.value))} />
        </label>
      </div>

      {kind === "move" && (
        <div className="mc-playground-axis-grid">
          <label>
            <span>dx (%)</span>
            <input type="number" min={-100} max={100} value={deltaX} onChange={(e) => setDeltaX(Number(e.target.value))} />
          </label>
          <label>
            <span>dy (%)</span>
            <input type="number" min={-100} max={100} value={deltaY} onChange={(e) => setDeltaY(Number(e.target.value))} />
          </label>
        </div>
      )}
      {kind === "scale" && (
        <label className="mc-playground-param-row">
          <span>{isEn ? "Scale factor" : "缩放倍数"}</span>
          <input type="number" step={0.05} min={0.1} max={5} value={scaleFactor} onChange={(e) => setScaleFactor(Number(e.target.value))} />
        </label>
      )}
      {kind === "rotate" && (
        <label className="mc-playground-param-row">
          <span>{isEn ? "Rotation (deg)" : "旋转角度 (°)"}</span>
          <input type="number" min={-360} max={360} value={rotationDeg} onChange={(e) => setRotationDeg(Number(e.target.value))} />
        </label>
      )}

      <div className="mc-playground-note-row">
        <input
          type="text"
          aria-label={isEn ? "Layer instruction note" : "图层操作备注"}
          placeholder={isEn ? "Optional note (e.g. subject on left)…" : "可选说明（例如：左侧人物）…"}
          value={note}
          onChange={(e) => setNote(e.target.value)}
        />
        <button type="button" className="mc-playground-add-btn" onClick={addAction}>
          {isEn ? "Add" : "添加指令"}
        </button>
      </div>

      {actions.length > 0 && (
        <div className="mc-playground-action-list">
          {actions.map((action) => (
            <div key={action.id} className="mc-playground-action-item">
              <span title={formatAxisRange(action.region)}>{formatSpatialLayerAction(action)}</span>
              <button
                type="button"
                aria-label={isEn ? "Remove layer command" : "移除图层指令"}
                onClick={() => onRemoveAction(action.id)}
              >
                <Trash2 size={12} aria-hidden="true" />
              </button>
            </div>
          ))}
          <button type="button" className="mc-playground-primary-btn" onClick={onSendToComposer}>
            <Send size={13} aria-hidden="true" />
            <span>{isEn ? "Apply layer commands to composer" : "将图层指令填入对话框"}</span>
          </button>
        </div>
      )}
    </aside>
  );
}

function canvasToPngBlob(canvas: HTMLCanvasElement): Promise<Blob | null> {
  return new Promise<Blob | null>((resolve) => {
    if (typeof canvas.toBlob === "function") {
      try {
        canvas.toBlob((blob) => {
          if (blob) {
            resolve(blob);
            return;
          }
          try {
            resolve(dataUrlToBlob(canvas.toDataURL("image/png")));
          } catch {
            resolve(null);
          }
        }, "image/png");
        return;
      } catch {
        // fall through to toDataURL
      }
    }
    try {
      resolve(dataUrlToBlob(canvas.toDataURL("image/png")));
    } catch {
      resolve(null);
    }
  });
}

function extensionForImageMime(mimeType: string): string {
  const normalized = mimeType.trim().toLowerCase().split(";", 1)[0];
  if (normalized === "image/png") return "png";
  if (normalized === "image/jpeg" || normalized === "image/jpg") return "jpg";
  if (normalized === "image/webp") return "webp";
  if (normalized === "image/gif") return "gif";
  if (normalized === "image/svg+xml") return "svg";
  return "png";
}

export function ImageSpritesheetPreview({
  title,
  animation,
}: {
  title: string;
  animation: AnimationVariantSupport;
}) {
  const { locale } = useI18n();
  const isEn = locale === "en-US";
  const [frameIndex, setFrameIndex] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [sourceLoaded, setSourceLoaded] = useState(false);
  const [canvasRendered, setCanvasRendered] = useState(false);
  const sourceImgRef = useRef<HTMLImageElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  const totalFrames = Math.max(1, animation.frameCount);
  const hasSeparateFrames = animation.frames.length > 1;
  const currentFrameSrc = hasSeparateFrames
    ? (animation.frames[frameIndex % animation.frames.length] || animation.spritesheetSrc)
    : animation.spritesheetSrc;
  const col = frameIndex % Math.max(1, animation.columns);
  const row = Math.floor(frameIndex / Math.max(1, animation.columns));
  const useGridCrop = !hasSeparateFrames && animation.columns * animation.rows > 1;

  useEffect(() => {
    setSourceLoaded(false);
    setCanvasRendered(false);
  }, [currentFrameSrc]);

  useEffect(() => {
    if (!playing || totalFrames <= 1) return;
    const interval = window.setInterval(() => {
      setFrameIndex((current) => (current + 1) % totalFrames);
    }, Math.max(60, Math.round(1000 / Math.max(1, animation.fps))));
    return () => window.clearInterval(interval);
  }, [playing, totalFrames, animation.fps]);

  useEffect(() => {
    const img = sourceImgRef.current;
    const canvas = canvasRef.current;
    if (!img || !canvas || !sourceLoaded) return;
    const natW = img.naturalWidth || img.width;
    const natH = img.naturalHeight || img.height;
    if (!natW || !natH) return;
    const rect = computeSpritesheetFrameRect({
      naturalWidth: natW,
      naturalHeight: natH,
      columns: animation.columns,
      rows: animation.rows,
      frameIndex,
      separateFrameUrls: hasSeparateFrames,
    });
    canvas.width = rect.sw;
    canvas.height = rect.sh;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    try {
      ctx.clearRect(0, 0, rect.sw, rect.sh);
      ctx.drawImage(img, rect.sx, rect.sy, rect.sw, rect.sh, 0, 0, rect.sw, rect.sh);
      setCanvasRendered(true);
    } catch {
      setCanvasRendered(false);
    }
  }, [sourceLoaded, frameIndex, animation.columns, animation.rows, hasSeparateFrames]);

  const exportSpritesheet = async () => {
    const baseName = `${title.replace(/\.[^.]+$/, "") || "sprite"}-frame-${frameIndex + 1}`;
    try {
      const img = sourceImgRef.current;
      const natW = img ? (img.naturalWidth || img.width) : 0;
      const natH = img ? (img.naturalHeight || img.height) : 0;

      // Primary path: render the exact cropped frame onto an offscreen canvas and encode genuine PNG bytes.
      if (img && natW > 0 && natH > 0) {
        const rect = computeSpritesheetFrameRect({
          naturalWidth: natW,
          naturalHeight: natH,
          columns: animation.columns,
          rows: animation.rows,
          frameIndex,
          separateFrameUrls: hasSeparateFrames,
        });
        const offscreen = document.createElement("canvas");
        offscreen.width = rect.sw;
        offscreen.height = rect.sh;
        const ctx = offscreen.getContext("2d");
        if (ctx) {
          ctx.clearRect(0, 0, rect.sw, rect.sh);
          ctx.drawImage(img, rect.sx, rect.sy, rect.sw, rect.sh, 0, 0, rect.sw, rect.sh);
          const pngBlob = await canvasToPngBlob(offscreen);
          if (pngBlob) {
            await saveBlobFile(pngBlob, `${baseName}.png`);
            pushToast(isEn ? "Cropped PNG frame exported." : "已导出裁切后的 PNG 单帧。", "info", 2200);
            return;
          }
        }
      }

      // Secondary path: decode fetched frame blob via createImageBitmap -> canvas -> cropped PNG.
      const response = await fetch(currentFrameSrc);
      const fetchedBlob = await response.blob();
      if (typeof createImageBitmap === "function") {
        try {
          const bitmap = await createImageBitmap(fetchedBlob);
          try {
            const rect = computeSpritesheetFrameRect({
              naturalWidth: bitmap.width,
              naturalHeight: bitmap.height,
              columns: animation.columns,
              rows: animation.rows,
              frameIndex,
              separateFrameUrls: hasSeparateFrames,
            });
            const offscreen = document.createElement("canvas");
            offscreen.width = rect.sw;
            offscreen.height = rect.sh;
            const ctx = offscreen.getContext("2d");
            if (ctx) {
              ctx.clearRect(0, 0, rect.sw, rect.sh);
              ctx.drawImage(bitmap, rect.sx, rect.sy, rect.sw, rect.sh, 0, 0, rect.sw, rect.sh);
              const pngBlob = await canvasToPngBlob(offscreen);
              if (pngBlob) {
                await saveBlobFile(pngBlob, `${baseName}.png`);
                pushToast(isEn ? "Cropped PNG frame exported." : "已导出裁切后的 PNG 单帧。", "info", 2200);
                return;
              }
            }
          } finally {
            bitmap.close();
          }
        } catch {
          // Fall through to PNG conversion / truthful MIME export
        }
      }

      try {
        const converted = await convertImageBlobToPng(fetchedBlob);
        await saveBlobFile(converted, `${baseName}.png`);
        pushToast(isEn ? "PNG frame exported." : "已导出 PNG 帧图像。", "info", 2200);
        return;
      } catch {
        const ext = extensionForImageMime(fetchedBlob.type || "image/png");
        await saveBlobFile(fetchedBlob, `${baseName}.${ext}`);
        pushToast(isEn ? `Frame exported (${ext.toUpperCase()}).` : `帧图像已导出（${ext.toUpperCase()}）。`, "info", 2200);
      }
    } catch (reason) {
      pushToast(reason instanceof Error ? reason.message : String(reason), "error");
    }
  };

  return (
    <div className="mc-playground-spritesheet" data-testid="image-spritesheet-preview">
      <div className="mc-playground-spritesheet-stage">
        <canvas
          ref={canvasRef}
          className="mc-playground-spritesheet-canvas"
          data-testid="spritesheet-frame-canvas"
          data-crop-col={col}
          data-crop-row={row}
          data-crop-columns={animation.columns}
          data-crop-rows={animation.rows}
          data-frame-index={frameIndex}
          hidden={!canvasRendered}
          aria-label={`${title} spritesheet frame ${frameIndex + 1}`}
        />
        <div
          className="mc-playground-spritesheet-viewport"
          data-grid-crop={useGridCrop ? "true" : "false"}
          data-crop-col={col}
          data-crop-row={row}
          hidden={canvasRendered}
        >
          <img
            ref={sourceImgRef}
            src={currentFrameSrc}
            alt={`${title} spritesheet frame ${frameIndex + 1}`}
            onLoad={() => setSourceLoaded(true)}
            style={
              useGridCrop
                ? {
                    width: `${animation.columns * 100}%`,
                    height: `${animation.rows * 100}%`,
                    maxWidth: "none",
                    maxHeight: "none",
                    transform: `translate(${(-col / animation.columns) * 100}%, ${(-row / animation.rows) * 100}%)`,
                  }
                : undefined
            }
          />
        </div>
        <span className="mc-playground-frame-badge">
          {`Frame ${frameIndex + 1} / ${totalFrames} · Grid ${animation.columns}×${animation.rows} (r${row + 1}, c${col + 1})`}
        </span>
      </div>
      <div className="mc-playground-spritesheet-controls">
        <button
          type="button"
          aria-label={isEn ? "Previous frame" : "上一帧"}
          onClick={() => setFrameIndex((current) => (current - 1 + totalFrames) % totalFrames)}
        >
          <ChevronLeft size={14} aria-hidden="true" />
        </button>
        <button
          type="button"
          aria-label={playing ? (isEn ? "Pause frames" : "暂停播放") : (isEn ? "Play frames" : "播放帧预览")}
          onClick={() => setPlaying((value) => !value)}
        >
          {playing ? <Pause size={14} aria-hidden="true" /> : <Play size={14} aria-hidden="true" />}
        </button>
        <button
          type="button"
          aria-label={isEn ? "Next frame" : "下一帧"}
          onClick={() => setFrameIndex((current) => (current + 1) % totalFrames)}
        >
          <ChevronRight size={14} aria-hidden="true" />
        </button>
        <button type="button" onClick={() => { void exportSpritesheet(); }}>
          <Download size={13} aria-hidden="true" />
          <span>{isEn ? "Export frame" : "导出帧"}</span>
        </button>
      </div>
    </div>
  );
}
