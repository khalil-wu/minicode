import { describe, expect, it } from "vitest";
import { browserCommentPlacement, clampBrowserCommentDrag } from "./browser-comment-placement";

describe("49173 browser comment placement", () => {
  const size = { width: 294, height: 44 };
  const at = (x: number, y: number, width = 633, height = 815) =>
    browserCommentPlacement({ width, height }, size, { id: "anchor", selector: "#target", viewportPoint: { x, y } });

  it("uses right, left, below, above, then fallback inside the guest", () => {
    expect(at(75, 80)).toEqual({ x: 100, y: 58 });
    expect(at(585, 80)).toEqual({ x: 266, y: 58 });
    expect(at(316, 80)).toEqual({ x: 169, y: 105 });
    expect(at(316, 798)).toEqual({ x: 169, y: 717 });
    expect(at(221, 40, 405, 105)).toEqual({ x: 95, y: 45 });
    expect(at(1, 1)).toEqual({ x: 54, y: 16 });
  });
  it("rescales both coordinates independently and centers non-pointer region targets", () => {
    expect(browserCommentPlacement({ width: 800, height: 300 }, size, {
      id: "area", selector: "", rect: { x: 30, y: 100, width: 40, height: 80 },
      viewportSize: { width: 400, height: 600 },
    })).toEqual({ x: 125, y: 48 });
  });
  it("does not let a drag leave the frame or jump on an undersized frame", () => {
    expect(clampBrowserCommentDrag(-999, 50, 500, 294)).toBe(-42);
    expect(clampBrowserCommentDrag(999, 50, 500, 294)).toBe(148);
    expect(clampBrowserCommentDrag(9, 50, 200, 294)).toBe(9);
  });
});
