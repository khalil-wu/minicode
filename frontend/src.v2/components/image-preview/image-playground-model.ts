import type { ImagePreviewItem } from "./image-preview-state";

export type PlaygroundViewMode = "focused" | "canvas";
export type AnimationDisplayVariant = "original" | "gif" | "spritesheet";
export type SpatialLayerActionKind = "move" | "scale" | "rotate" | "delete";

export interface NormalizedAxisRange {
  xStart: number;
  xEnd: number;
  yStart: number;
  yEnd: number;
}

export interface SpatialLayerAction {
  id: string;
  imageId: string;
  imageTitle: string;
  kind: SpatialLayerActionKind;
  region: NormalizedAxisRange;
  deltaX?: number;
  deltaY?: number;
  scaleFactor?: number;
  rotationDeg?: number;
  note?: string;
}

const pct = (value: number): string => `${(Math.min(1, Math.max(0, value)) * 100).toFixed(1)}%`;

export function formatAxisRange(range: NormalizedAxisRange): string {
  const x0 = Math.min(range.xStart, range.xEnd);
  const x1 = Math.max(range.xStart, range.xEnd);
  const y0 = Math.min(range.yStart, range.yEnd);
  const y1 = Math.max(range.yStart, range.yEnd);
  return `x: ${pct(x0)}–${pct(x1)}, y: ${pct(y0)}–${pct(y1)}`;
}

export function formatSpatialLayerAction(action: SpatialLayerAction): string {
  const regionText = formatAxisRange(action.region);
  const noteSuffix = action.note?.trim() ? ` — ${action.note.trim()}` : "";
  if (action.kind === "move") {
    const dx = ((action.deltaX ?? 0) * 100).toFixed(1);
    const dy = ((action.deltaY ?? 0) * 100).toFixed(1);
    return `Move layer [${regionText}] by (dx: ${dx}%, dy: ${dy}%)${noteSuffix}`;
  }
  if (action.kind === "scale") {
    const factor = (action.scaleFactor ?? 1).toFixed(2);
    return `Scale layer [${regionText}] by ${factor}x${noteSuffix}`;
  }
  if (action.kind === "rotate") {
    const deg = Math.round(action.rotationDeg ?? 0);
    return `Rotate layer [${regionText}] by ${deg}°${noteSuffix}`;
  }
  return `Delete selection [${regionText}] and cleanly inpaint background${noteSuffix}`;
}

export function formatBatchPlaygroundPrompt(options: {
  items: ImagePreviewItem[];
  selectedIds: string[];
  annotationsByItem: Record<string, string>;
  spatialActions: SpatialLayerAction[];
  extraPrompt?: string;
}): string {
  const sections: string[] = [];
  const selectedSet = new Set(options.selectedIds);
  const targetItems = options.items.filter(
    (item) => selectedSet.has(item.id) || Boolean(options.annotationsByItem[item.id]?.trim()),
  );

  if (targetItems.length > 0) {
    sections.push("[Image Playground Batch Edit Instructions]");
    targetItems.forEach((item, index) => {
      const label = item.title || item.alt || item.id;
      const note = options.annotationsByItem[item.id]?.trim();
      sections.push(`${index + 1}. Image "${label}": ${note || "Include as reference image"}`);
    });
  }

  if (options.spatialActions.length > 0) {
    sections.push("", "[Spatial Layer Operations]");
    options.spatialActions.forEach((action, index) => {
      sections.push(`${index + 1}. [${action.imageTitle}] ${formatSpatialLayerAction(action)}`);
    });
  }

  const trimmedExtra = options.extraPrompt?.trim();
  if (trimmedExtra) {
    sections.push("", trimmedExtra);
  }

  return sections.join("\n").trim();
}

export interface AnimationVariantSupport {
  hasAnimation: boolean;
  originalSrc: string;
  gifSrc: string;
  spritesheetSrc: string;
  frames: string[];
  columns: number;
  rows: number;
  frameCount: number;
  fps: number;
}

export function resolveAnimationVariants(item: ImagePreviewItem): AnimationVariantSupport {
  const anim = item.animation;
  const isGifFile = item.mediaType?.toLowerCase() === "image/gif"
    || /\.gif(?:[?#]|$)/i.test(item.src)
    || /\.gif$/i.test(item.filePath ?? "")
    || /\.gif$/i.test(item.title ?? "");
  const hasAnimation = Boolean(
    anim?.gifUrl
    || anim?.spritesheetUrl
    || (anim?.frames && anim.frames.length > 1)
    || isGifFile,
  );
  const frames = anim?.frames && anim.frames.length > 0 ? anim.frames : [item.src];
  const frameCount = anim?.frameCount ?? Math.max(frames.length, hasAnimation ? 4 : 1);
  const columns = anim?.columns ?? Math.min(4, Math.max(1, frameCount));
  const rows = anim?.rows ?? Math.max(1, Math.ceil(frameCount / columns));
  return {
    hasAnimation,
    originalSrc: item.src,
    gifSrc: anim?.gifUrl || item.src,
    spritesheetSrc: anim?.spritesheetUrl || item.src,
    frames,
    columns,
    rows,
    frameCount,
    fps: anim?.fps ?? 8,
  };
}
