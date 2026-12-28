export const IMAGE_PREVIEW_ZOOM_RAMP = [
  25, 33, 50, 67, 75, 80, 90, 100, 110, 125, 150, 175, 200, 250, 300, 400, 500,
] as const;

export const IMAGE_PREVIEW_MENU_PRESETS = [25, 50, 100, 150, 200] as const;

export interface ImageDimensions {
  width: number;
  height: number;
}

export function computeFitZoomPercent(
  naturalSize: ImageDimensions | null,
  viewportSize: ImageDimensions | null,
): number | null {
  if (!naturalSize || !viewportSize) return null;
  if (naturalSize.width <= 0 || naturalSize.height <= 0) return null;
  if (viewportSize.width <= 0 || viewportSize.height <= 0) return null;
  const raw = 100 * Math.min(1, viewportSize.width / naturalSize.width, viewportSize.height / naturalSize.height);
  return Number.isFinite(raw) && raw > 0 ? raw : null;
}

export function computeZoomRamp(fitZoom: number | null): number[] {
  if (fitZoom === null || (IMAGE_PREVIEW_ZOOM_RAMP as readonly number[]).includes(fitZoom)) {
    return [...IMAGE_PREVIEW_ZOOM_RAMP];
  }
  return [...IMAGE_PREVIEW_ZOOM_RAMP, fitZoom].sort((a, b) => a - b);
}

export function wheelZoomPoint(
  event: WheelEvent,
  fallback: { clientX: number; clientY: number } | null,
  bounds: DOMRect,
): { clientX: number; clientY: number } {
  const inside = (point: { clientX: number; clientY: number }) =>
    point.clientX >= bounds.left
    && point.clientX <= bounds.right
    && point.clientY >= bounds.top
    && point.clientY <= bounds.bottom;
  const point = { clientX: event.clientX, clientY: event.clientY };
  if ((point.clientX !== 0 || point.clientY !== 0) && inside(point)) return point;
  if (fallback && inside(fallback)) return fallback;
  return {
    clientX: bounds.left + bounds.width / 2,
    clientY: bounds.top + bounds.height / 2,
  };
}

export function pinchPoints(points: Map<number, { clientX: number; clientY: number }>) {
  const values = points.values();
  const first = values.next().value;
  const second = values.next().value;
  if (!first || !second) return null;
  const distance = Math.hypot(first.clientX - second.clientX, first.clientY - second.clientY);
  if (distance <= 0) return null;
  return {
    clientX: (first.clientX + second.clientX) / 2,
    clientY: (first.clientY + second.clientY) / 2,
    distance,
  };
}
