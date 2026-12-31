import type { BrowserOverlayAnchor, BrowserSavedComment } from "../desktop/runtime";
import type { BrowserAnnotationContextRef, BrowserSelection } from "../stores/types";

// The same selection array survives the shallow copies made by the composer
// and its retry slots. Pixels never enter context_refs, localStorage, IPC, or
// a restored transcript. Only an explicitly submitted image gets an artifact.
interface Snapshot {
  id: string;
  url: string;
  owner: () => string;
  dataUrl: string;
}
const snapshots = new WeakMap<BrowserSelection[], Snapshot>();

// 49173 webview 509236:10104776, localBrowserCommentMetadata → browserSelections.
export function browserSelections(anchors: BrowserOverlayAnchor[]): BrowserSelection[] {
  return anchors.map(anchor => !anchor.selector && anchor.rect ? { kind: "region", rect: { ...anchor.rect } } : {
    kind: "element",
    elementType: anchor.tagName?.toLowerCase() || undefined,
    immediateText: anchor.text?.trim() || anchor.selector || undefined,
    selector: anchor.selector || undefined,
    markerViewportPoint: anchor.viewportPoint && { ...anchor.viewportPoint },
  });
}

export function restoreBrowserSelections(input: unknown): BrowserSelection[] | undefined {
  if (!Array.isArray(input) || !input.length) return;
  const selections: BrowserSelection[] = [];
  for (const item of input) {
    if (item?.kind === "region") {
      const { x, y, width, height } = item.rect ?? {};
      selections.push({ kind: "region", ...([x, y, width, height].every(Number.isFinite) && width > 0 && height > 0
        ? { rect: { x, y, width, height } } : {}) });
    } else if (item?.kind === "element") {
      const { x, y } = item.markerViewportPoint ?? {};
      selections.push({
        kind: "element",
        elementType: typeof item.elementType === "string" ? item.elementType : undefined,
        immediateText: typeof item.immediateText === "string" ? item.immediateText : undefined,
        selector: typeof item.selector === "string" ? item.selector : undefined,
        ...(Number.isFinite(x) && Number.isFinite(y) ? { markerViewportPoint: { x, y } } : {}),
      });
    } else return;
  }
  return selections;
}

// edW keeps the primary and additional anchors in a single annotation.
// The manual editor has independently restorable per-anchor references.
// Rejoin them for presentation only while their source and body still match.
export function browserCommentGroups(refs: readonly BrowserAnnotationContextRef[]) {
  const result: BrowserAnnotationContextRef[] = [];
  for (const ref of refs) {
    const first = result.at(-1);
    const index = first?.browserSelections?.length ?? 0;
    if (index && first?.path.startsWith("browser-comment:") && !first.path.startsWith("browser-comment:batch:") && first.path.endsWith(":0")
      && ref.path === first.path.slice(0, -1) + index && ref.url === first.url
      && ref.targetId === first.targetId && ref.note === first.note && ref.browserSelections?.length) {
      result[result.length - 1] = { ...first, browserSelections: [...first.browserSelections!, ...ref.browserSelections] };
    } else result.push(ref);
  }
  return result;
}

// Only use the native saved crop. Never recapture a tab after navigation or
// take a new screenshot on a retry. Detached submissions have no preview.
export function rememberBrowserScreenshot(
  ref: BrowserAnnotationContextRef, comment: BrowserSavedComment, owner: () => string, includeElement: boolean,
) {
  const { previewDataUrl, primaryAnchor: { rect, selector } } = comment;
  if (!ref.browserSelections?.length || !rect || !(rect.width > 0 && rect.height > 0)
    || (selector && !includeElement) || !previewDataUrl?.startsWith("data:image/png;base64,")) return;
  const id = "browser-screenshot-" + crypto.randomUUID();
  ref.browserScreenshotId = id;
  snapshots.set(ref.browserSelections, { id, owner, url: ref.url, dataUrl: previewDataUrl });
}

export function browserSnapshot(ref: BrowserAnnotationContextRef) {
  const snapshot = ref.browserSelections && snapshots.get(ref.browserSelections);
  return snapshot && snapshot.id === ref.browserScreenshotId && snapshot.url === ref.url ? snapshot : undefined;
}
