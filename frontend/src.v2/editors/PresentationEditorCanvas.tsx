import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
} from "react";
import type {
  PresentationSlideRecord,
  SlideElementCrop,
  SlideElementRecord,
} from "../desktop/runtime";
import {
  cropRatioToPercent,
  sanitizeCssBackground,
} from "../lib/artifact-session-client";
import { ArtifactChartSvg } from "./ArtifactChartSvg";

export type CropHandleId = "nw" | "n" | "ne" | "e" | "se" | "s" | "sw" | "w";

export const SLIDE_CROP_HANDLES: ReadonlyArray<{
  id: CropHandleId;
  top?: number | string;
  right?: number | string;
  bottom?: number | string;
  left?: number | string;
  cursor: string;
}> = [
  { id: "nw", top: -4, left: -4, cursor: "nwse-resize" },
  { id: "n", top: -4, left: "calc(50% - 4px)", cursor: "ns-resize" },
  { id: "ne", top: -4, right: -4, cursor: "nesw-resize" },
  { id: "e", top: "calc(50% - 4px)", right: -4, cursor: "ew-resize" },
  { id: "se", bottom: -4, right: -4, cursor: "nwse-resize" },
  { id: "s", bottom: -4, left: "calc(50% - 4px)", cursor: "ns-resize" },
  { id: "sw", bottom: -4, left: -4, cursor: "nesw-resize" },
  { id: "w", top: "calc(50% - 4px)", left: -4, cursor: "ew-resize" },
];

export function slideDimensionsForAspectRatio(aspectRatio?: string): { width: number; height: number } {
  if (aspectRatio === "4:3") return { width: 800, height: 600 };
  if (aspectRatio === "16:10") return { width: 800, height: 500 };
  return { width: 800, height: 450 };
}

export function isSafeSlideImageSrc(src: string): boolean {
  const trimmed = src.trim();
  if (!trimmed) return false;
  if (/^data:image\/(png|jpeg|jpg|gif|webp|svg\+xml|bmp);base64,/i.test(trimmed)) return true;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === "https:" || parsed.protocol === "http:";
  } catch {
    return false;
  }
}

type ExtendedSlideElement = SlideElementRecord & {
  rotation?: number;
  bold?: boolean;
  italic?: boolean;
  underline?: boolean;
  align?: "left" | "center" | "right" | "justify";
  fontFamily?: string;
};

function SlideVectorShape({
  shape,
  fill,
  border,
}: {
  shape: string;
  fill: string;
  border?: SlideElementRecord["border"];
}) {
  const stroke = border && border.style !== "none" ? border.color || "#2563eb" : "none";
  const strokeWidth = border && border.style !== "none" ? Math.max(1, border.width || 2) : 0;
  const strokeDasharray = border?.style === "dashed"
    ? "6 4"
    : border?.style === "dotted"
      ? "2 3"
      : undefined;

  if (shape === "triangle") {
    return (
      <svg
        viewBox="0 0 100 100"
        preserveAspectRatio="none"
        aria-hidden="true"
        style={{ position: "absolute", inset: 0, width: "100%", height: "100%" }}
      >
        <polygon
          points="50,3 97,97 3,97"
          fill={fill}
          stroke={stroke}
          strokeWidth={strokeWidth}
          strokeDasharray={strokeDasharray}
          vectorEffect="non-scaling-stroke"
        />
      </svg>
    );
  }
  if (shape === "diamond") {
    return (
      <svg
        viewBox="0 0 100 100"
        preserveAspectRatio="none"
        aria-hidden="true"
        style={{ position: "absolute", inset: 0, width: "100%", height: "100%" }}
      >
        <polygon
          points="50,3 97,50 50,97 3,50"
          fill={fill}
          stroke={stroke}
          strokeWidth={strokeWidth}
          strokeDasharray={strokeDasharray}
          vectorEffect="non-scaling-stroke"
        />
      </svg>
    );
  }
  if (shape === "arrow") {
    return (
      <svg
        viewBox="0 0 100 100"
        preserveAspectRatio="none"
        aria-hidden="true"
        style={{ position: "absolute", inset: 0, width: "100%", height: "100%" }}
      >
        <polygon
          points="3,28 64,28 64,6 97,50 64,94 64,72 3,72"
          fill={fill}
          stroke={stroke}
          strokeWidth={strokeWidth}
          strokeDasharray={strokeDasharray}
          vectorEffect="non-scaling-stroke"
        />
      </svg>
    );
  }
  if (shape === "callout") {
    return (
      <svg
        viewBox="0 0 100 100"
        preserveAspectRatio="none"
        aria-hidden="true"
        style={{ position: "absolute", inset: 0, width: "100%", height: "100%" }}
      >
        <path
          d="M8,6 H92 Q96,6 96,10 V70 Q96,74 92,74 H36 L16,95 L22,74 H8 Q4,74 4,70 V10 Q4,6 8,6 Z"
          fill={fill}
          stroke={stroke}
          strokeWidth={strokeWidth}
          strokeDasharray={strokeDasharray}
          vectorEffect="non-scaling-stroke"
        />
      </svg>
    );
  }
  return null;
}

function SlideImageBody({
  element,
  clipInset,
  interactive,
  isEn,
}: {
  element: SlideElementRecord;
  clipInset?: string;
  interactive: boolean;
  isEn: boolean;
}) {
  const [broken, setBroken] = useState(false);

  useEffect(() => {
    setBroken(false);
  }, [element.src]);

  if (!element.src || !isSafeSlideImageSrc(element.src)) {
    return (
      <div
        className="mc-ppt-image-placeholder"
        style={{
          width: "100%",
          height: "100%",
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          fontSize: 12,
          color: "#64748b",
          clipPath: clipInset,
          textAlign: "center",
          padding: 8,
          boxSizing: "border-box",
        }}
      >
        {element.alt || (interactive
          ? (isEn ? "Set image URL in inspector" : "在右侧检视器填入图片 URL")
          : (isEn ? "Image unavailable" : "图片未配置"))}
      </div>
    );
  }

  if (broken) {
    return (
      <div
        className="mc-ppt-image-error"
        data-image-error="true"
        role="img"
        aria-label={element.alt || (isEn ? "Failed to load image" : "图片加载失败")}
        style={{
          width: "100%",
          height: "100%",
          display: "flex",
          flexDirection: "column",
          alignItems: "center",
          justifyContent: "center",
          gap: 4,
          background: "rgba(239, 68, 68, 0.08)",
          color: "#dc2626",
          fontSize: 12,
          padding: 8,
          boxSizing: "border-box",
          textAlign: "center",
        }}
      >
        <span>{isEn ? "Image failed to load" : "图片加载失败"}</span>
        {element.alt && <span style={{ fontSize: 11, opacity: 0.8 }}>{element.alt}</span>}
      </div>
    );
  }

  return (
    <img
      src={element.src}
      alt={element.alt || "Slide image"}
      draggable={false}
      onError={() => setBroken(true)}
      style={{
        width: "100%",
        height: "100%",
        objectFit: "cover",
        display: "block",
        clipPath: clipInset,
      }}
    />
  );
}

export interface PresentationEditorCanvasProps {
  slide: PresentationSlideRecord;
  aspectRatio?: string;
  mode: "edit" | "present" | "thumbnail";
  isEn: boolean;
  /** Explicit scale multiplier; when `fitContainer` is true, scale is computed dynamically via ResizeObserver */
  scale?: number;
  fitContainer?: boolean;
  selectedElementId?: string | null;
  cropPreview?: { elementId: string; crop: SlideElementCrop } | null;
  onSelectElement?: (elementId: string | null) => void;
  onCropHandlePointerDown?: (
    event: ReactPointerEvent<HTMLSpanElement>,
    element: SlideElementRecord,
    handleId: CropHandleId,
  ) => void;
  testId?: string;
}

export function PresentationEditorCanvas({
  slide,
  aspectRatio = "16:9",
  mode,
  isEn,
  scale: fixedScale = 1,
  fitContainer = false,
  selectedElementId = null,
  cropPreview = null,
  onSelectElement,
  onCropHandlePointerDown,
  testId,
}: PresentationEditorCanvasProps) {
  const hostRef = useRef<HTMLDivElement>(null);
  const { width: baseWidth, height: baseHeight } = useMemo(
    () => slideDimensionsForAspectRatio(aspectRatio),
    [aspectRatio],
  );
  const [measuredScale, setMeasuredScale] = useState<number>(fixedScale);

  useEffect(() => {
    if (!fitContainer) {
      setMeasuredScale(fixedScale);
      return;
    }
    const el = hostRef.current;
    if (!el) return;
    const recompute = () => {
      const cw = el.clientWidth;
      const ch = el.clientHeight;
      if (cw > 0 && ch > 0) {
        const nextScale = Math.min(cw / baseWidth, ch / baseHeight);
        if (Number.isFinite(nextScale) && nextScale > 0) {
          setMeasuredScale(nextScale);
        }
      }
    };
    recompute();
    if (typeof ResizeObserver !== "undefined") {
      const ro = new ResizeObserver(recompute);
      ro.observe(el);
      return () => ro.disconnect();
    }
    return undefined;
  }, [fitContainer, fixedScale, baseWidth, baseHeight]);

  const effectiveScale = fitContainer ? measuredScale : fixedScale;
  const interactive = mode === "edit";

  const canvasNode = (
    <div
      className="mc-ppt-canvas"
      data-testid={testId}
      data-canvas-mode={mode}
      data-slide-id={slide.id}
      data-slide-aspect-ratio={aspectRatio}
      style={{
        width: baseWidth,
        height: baseHeight,
        background: sanitizeCssBackground(slide.background),
        transform: effectiveScale !== 1 ? `scale(${effectiveScale})` : undefined,
        transformOrigin: "top left",
        pointerEvents: mode === "thumbnail" ? "none" : undefined,
      }}
      onMouseDown={(e) => {
        if (interactive && e.target === e.currentTarget) {
          onSelectElement?.(null);
        }
      }}
    >
      {(slide.elements || []).map((rawEl) => {
        const el = rawEl as ExtendedSlideElement;
        const selected = interactive && el.id === selectedElementId;
        const borderCss = el.border && el.border.style !== "none"
          ? `${el.border.width}px ${el.border.style} ${el.border.color}`
          : undefined;
        const activeCrop = interactive && cropPreview?.elementId === el.id ? cropPreview.crop : el.crop;
        const clipInset = activeCrop
          ? `inset(${cropRatioToPercent(activeCrop.top)}% ${cropRatioToPercent(activeCrop.right)}% ${cropRatioToPercent(activeCrop.bottom)}% ${cropRatioToPercent(activeCrop.left)}%)`
          : undefined;
        const shapeName = String(el.shape || "rect").toLowerCase();
        const isVectorShape = el.kind === "shape" && ["triangle", "diamond", "arrow", "callout"].includes(shapeName);
        const shapeFill = el.fill ? sanitizeCssBackground(el.fill) : "#dbeafe";
        const rotationCss = Number.isFinite(Number(el.rotation)) && Number(el.rotation) !== 0
          ? `rotate(${Number(el.rotation)}deg)`
          : undefined;

        return (
          <div
            key={el.id}
            className="mc-ppt-element"
            data-element-id={el.id}
            data-element-kind={el.kind}
            data-shape-kind={el.kind === "shape" ? shapeName : undefined}
            data-selected={selected ? "true" : undefined}
            style={{
              left: el.x,
              top: el.y,
              width: el.width,
              height: el.height,
              transform: rotationCss,
              background: el.kind === "shape"
                ? (isVectorShape ? "transparent" : shapeFill)
                : (el.kind === "text" && el.fill ? sanitizeCssBackground(el.fill) : undefined),
              borderRadius: el.kind === "shape" && !isVectorShape
                ? (shapeName === "ellipse" ? "999px" : shapeName === "rounded" ? "12px" : "2px")
                : undefined,
              border: isVectorShape ? undefined : borderCss,
              color: el.color || "#111827",
              fontSize: el.fontSize || 18,
              fontWeight: el.bold ? 700 : undefined,
              fontStyle: el.italic ? "italic" : undefined,
              textDecoration: el.underline ? "underline" : undefined,
              textAlign: el.align,
              fontFamily: el.fontFamily,
              padding: el.kind === "image" ? 0 : 6,
              cursor: interactive ? "pointer" : "default",
            }}
            onMouseDown={(e) => {
              if (!interactive) return;
              e.stopPropagation();
              onSelectElement?.(el.id);
            }}
          >
            {isVectorShape && (
              <SlideVectorShape shape={shapeName} fill={shapeFill} border={el.border} />
            )}
            {el.kind === "text" && (
              <div style={{ whiteSpace: "pre-wrap", width: "100%", height: "100%", overflow: "hidden" }}>
                {el.text || ""}
              </div>
            )}
            {el.kind === "shape" && (
              <div
                style={{
                  position: "relative",
                  zIndex: 1,
                  width: "100%",
                  height: "100%",
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "center",
                  textAlign: el.align || "center",
                  whiteSpace: "pre-wrap",
                }}
              >
                {el.text || ""}
              </div>
            )}
            {el.kind === "image" && (
              <SlideImageBody
                element={el}
                clipInset={clipInset}
                interactive={interactive}
                isEn={isEn}
              />
            )}
            {el.kind === "chart" && (
              <ArtifactChartSvg
                type={el.chartType || "bar"}
                title={el.title}
                series={el.series}
                width={Math.max(120, el.width - 12)}
                height={Math.max(80, el.height - 12)}
              />
            )}
            {selected && el.kind === "image" && onCropHandlePointerDown && SLIDE_CROP_HANDLES.map((handle) => (
              <span
                key={handle.id}
                className="mc-ppt-crop-handle"
                data-crop-handle={handle.id}
                style={{
                  top: handle.top,
                  right: handle.right,
                  bottom: handle.bottom,
                  left: handle.left,
                  cursor: handle.cursor,
                }}
                onPointerDown={(event) => onCropHandlePointerDown(event, el, handle.id)}
              />
            ))}
          </div>
        );
      })}
    </div>
  );

  if (fitContainer) {
    return (
      <div
        ref={hostRef}
        className="mc-ppt-canvas-fit-host"
        data-testid={testId ? `${testId}-fit-host` : undefined}
      >
        <div
          className="mc-ppt-canvas-scaled-box"
          style={{
            width: Math.max(1, Math.round(baseWidth * effectiveScale)),
            height: Math.max(1, Math.round(baseHeight * effectiveScale)),
          }}
        >
          {canvasNode}
        </div>
      </div>
    );
  }

  if (effectiveScale !== 1) {
    return (
      <div
        className="mc-ppt-canvas-scaled-box"
        style={{
          width: Math.max(1, Math.round(baseWidth * effectiveScale)),
          height: Math.max(1, Math.round(baseHeight * effectiveScale)),
        }}
      >
        {canvasNode}
      </div>
    );
  }

  return canvasNode;
}
