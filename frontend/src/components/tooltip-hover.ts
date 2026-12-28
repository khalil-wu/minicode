type Point = { x: number; y: number };

// GgYN TooltipContentHoverable: the padded exit points and destination form
// a convex corridor, so crossing the gap does not dismiss interactive content.
export function tooltipHoverCorridor(point: Point, from: DOMRect, to: DOMRect): Point[] {
  const distances = [Math.abs(from.left - point.x), Math.abs(from.right - point.x),
    Math.abs(from.top - point.y), Math.abs(from.bottom - point.y)];
  const side = distances.indexOf(Math.min(...distances));
  const exit = side === 0 ? [{ x: point.x + 5, y: point.y - 5 }, { x: point.x + 5, y: point.y + 5 }]
    : side === 1 ? [{ x: point.x - 5, y: point.y - 5 }, { x: point.x - 5, y: point.y + 5 }]
    : side === 2 ? [{ x: point.x - 5, y: point.y + 5 }, { x: point.x + 5, y: point.y + 5 }]
    : [{ x: point.x - 5, y: point.y - 5 }, { x: point.x + 5, y: point.y - 5 }];
  const points = [...exit, { x: to.left, y: to.top }, { x: to.right, y: to.top },
    { x: to.right, y: to.bottom }, { x: to.left, y: to.bottom }];
  points.sort((a, b) => a.x - b.x || a.y - b.y);
  const half = (ordered: Point[]) => {
    const hull: Point[] = [];
    for (const point of ordered) {
      while (hull.length >= 2) {
        const last = hull[hull.length - 1], before = hull[hull.length - 2];
        if ((last.x - before.x) * (point.y - before.y) < (last.y - before.y) * (point.x - before.x)) break;
        hull.pop();
      }
      hull.push(point);
    }
    hull.pop();
    return hull;
  };
  return half(points).concat(half(points.slice().reverse()));
}

export function pointInTooltipCorridor(point: Point, polygon: Point[]): boolean {
  let inside = false;
  for (let current = 0, previous = polygon.length - 1; current < polygon.length; previous = current++) {
    const a = polygon[current], b = polygon[previous];
    if ((a.y > point.y) !== (b.y > point.y)
      && point.x < (b.x - a.x) * (point.y - a.y) / (b.y - a.y) + a.x) inside = !inside;
  }
  return inside;
}
