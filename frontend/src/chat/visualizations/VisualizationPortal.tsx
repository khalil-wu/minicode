import type { CSSProperties, ReactNode } from "react";
import { createPortal } from "react-dom";

/** JNtf.w sizes and zooms the viewport portal independently of document rem. */
export function VisualizationPortal({ children, windowZoom, style }: {
  children: ReactNode; windowZoom: number; style?: CSSProperties;
}) {
  return createPortal(<div className="mc-visualization-portal" style={{
    ...style, "--codex-window-zoom": String(windowZoom), width: `calc(100vw / ${windowZoom})`, height: `calc(100dvh / ${windowZoom})`,
    zoom: windowZoom === 1 ? undefined : windowZoom,
  } as CSSProperties}><div className="mc-visualization-portal-isolate">{children}</div></div>, document.body);
}
