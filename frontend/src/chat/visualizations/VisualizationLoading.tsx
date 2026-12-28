import { useLayoutEffect, useRef, type CSSProperties } from "react";
import type { VisualizationLabels } from "./visualization-labels";
import type { VisualizationTheme } from "./visualization-document";

const visibilityObservers = new WeakMap<Document, { observer: IntersectionObserver; targets: Map<Element, (visible: boolean) => void> }>();
const animationPlayState = "--decorative-animation-play-state";

/** aqd9 pauses decorative placeholders while their actual element is unseen. */
export function observeVisualizationPlaceholder(element: HTMLElement) {
  if (typeof IntersectionObserver === "undefined") return undefined;
  const owner = element.ownerDocument;
  let entry = visibilityObservers.get(owner);
  if (entry === undefined) {
    const targets = new Map<Element, (visible: boolean) => void>();
    const observer = new IntersectionObserver(records => {
      for (const record of records) targets.get(record.target)?.(record.isIntersecting);
    });
    entry = { targets, observer };
    visibilityObservers.set(owner, entry);
  }
  const update = (visible: boolean) => {
    if (visible) element.style.removeProperty(animationPlayState);
    else element.style.setProperty(animationPlayState, "paused");
  };
  update(false);
  entry.targets.set(element, update);
  entry.observer.observe(element);
  const current = entry;
  return () => {
    current.targets.delete(element); current.observer.unobserve(element);
    element.style.removeProperty(animationPlayState);
    if (current.targets.size === 0) { current.observer.disconnect(); visibilityObservers.delete(owner); }
  };
}

export function VisualizationLoading({ height, variant, theme, labels, overlay = false }: {
  height?: number; variant: "inline" | "live"; theme: VisualizationTheme; labels: VisualizationLabels; overlay?: boolean;
}) {
  const node = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => observeVisualizationPlaceholder(node.current!), []);
  return <div ref={node} role="status" aria-label={labels.loading} data-loading-indicator="" data-theme={theme}
    data-animate={variant === "inline" ? "true" : undefined}
    className={`mc-visualization-loading${variant === "inline" ? " mc-visualization-loading-inline" : ""}${overlay ? " mc-visualization-loading-overlay" : ""}`}
    style={height === undefined ? undefined : { height } as CSSProperties} />;
}
