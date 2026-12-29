import type { BrowserOverlayAnchor } from "../desktop/runtime";

type Point = { x: number; y: number };
type Size = { width: number; height: number };

const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(Math.round(value), max));

// 49173 early-bootstrap.js 53630 tp / tu, editor branch without a page
// metadata header. The 26px pin has a 12px gap to the nearest card edge.
export function browserCommentPlacement(
  viewport: Size,
  surface: Size,
  anchor: BrowserOverlayAnchor,
): Point {
  const { width, height } = viewport;
  const right = width - surface.width - 16;
  const bottom = height - surface.height - 16;
  const rect = anchor.rect;
  const point = anchor.viewportPoint ?? (rect && { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 });
  if (point) {
    const x = clamp(point.x * width / (anchor.viewportSize?.width || width), 29, width - 29);
    const y = clamp(point.y * height / (anchor.viewportSize?.height || height), 29, height - 29);
    const middle = clamp(y - 22, 16, bottom);
    if (x + 25 <= right) return { x: x + 25, y: middle };
    if (x - 25 - surface.width >= 16) return { x: x - 25 - surface.width, y: middle };
    const center = clamp(x - surface.width / 2, 16, right);
    if (y + 25 <= bottom) return { x: center, y: y + 25 };
    if (y - 25 - surface.height >= 16) return { x: center, y: y - 25 - surface.height };
  }
  return { x: Math.max(16, right), y: Math.max(16, bottom) };
}

// 49173 nFeD.nl. Repositioning has an 8px inset independent of placement.
export const clampBrowserCommentDrag = (offset: number, origin: number, extent: number, size: number) =>
  size + 16 > extent ? offset : Math.min(Math.max(offset, 8 - origin), extent - size - origin - 8);
