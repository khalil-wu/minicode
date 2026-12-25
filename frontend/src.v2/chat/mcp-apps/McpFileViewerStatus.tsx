import { useLayoutEffect, useRef, useState } from "react";
import { Tip } from "../../components/Tooltip";
import { useI18n } from "../../i18n";
import { useAppStore } from "../../stores";
import "./McpFileViewerStatus.css";

// Lvmh.P → zI6Y.X, fullSurface. A failed viewer has no admitted app or frame.
export function McpFileViewerStatus({ title, loading, retry }: {
  title: string; loading: boolean; retry: () => void;
}) {
  const { locale, formatMessage } = useI18n();
  if (loading) return <div className="mc-mcp-app-status" role="status" aria-busy="true">
    {locale === "en-US" ? 'Loading ' + title + '…' : '正在加载 ' + title + '…'}
  </div>;
  return <div className="mc-mcp-viewer-recovery">
    <div className="mc-mcp-viewer-content">
      <div className="mc-mcp-viewer-art">
        <img src={import.meta.env.BASE_URL + "pets/fallen-pet.avif"} alt="" draggable={false} />
      </div>
      <div role="alert">
        <h1>{title ? formatMessage({ id: "operationError.displayApp" }, { appName: title })
          : formatMessage({ id: "operationError.displayUnnamedApp" })}</h1>
      </div>
      <div className="mc-mcp-viewer-actions">
        <button type="button" onClick={retry}>{formatMessage({ id: "codex.mcpTool.mcpAppRetry" })}</button>
      </div>
    </div>
  </div>;
}

interface ViewerLogo { logoUrl: string; logoDarkUrl: string }

export interface ViewerApproval {
  plugin: string;
  extension: string;
  path: string;
  icon?: string | (ViewerLogo & { serverIcon?: ViewerLogo });
  choose: (choice: "always" | "once" | "default") => void;
}

// a281.C → viGm.K → tnXU.X → m76v.R → ZO90.R, non-monochrome, 32px.
function ViewerIcon({ icon }: Pick<ViewerApproval, "icon">) {
  const dark = useAppStore(state => state.resolvedTheme === "dark");
  const source = (logo?: ViewerLogo | string) => {
    const url = (typeof logo === "string" ? logo : dark ? logo?.logoDarkUrl : logo?.logoUrl)?.trim();
    return url?.startsWith("https://") || url?.startsWith("data:") ? url : undefined;
  };
  const tool = source(icon);
  const server = source(typeof icon === "object" ? icon.serverIcon : undefined);
  return <ViewerImage key={tool} src={tool} fallback={server} />;
}

function ViewerImage({ src, fallback }: { src?: string; fallback?: string }) {
  const [failed, setFailed] = useState(false);
  if (!failed && src) {
    return <img src={src} alt="" width={32} height={32} onError={() => setFailed(true)} />;
  }
  if (fallback) return <ViewerImage key={fallback} src={fallback} />;
  // zeOu.S9 (953835.37b8cf3858.js).
  return <svg aria-hidden="true" focusable="false" width="32" height="32" viewBox="0 0 32 32">
    <path fill="currentColor" fillRule="evenodd" clipRule="evenodd" d="M16.825 3.175c8.225 0 12.3 6.05 12.3 11.525 0 2.325-0.975 4.675-2.675 6.025-0.9 0.725-1.975 1.125-3.125 1.125-1.05 0-2.15-0.325-3.25-1.025-1.075 0.875-2.375 1.475-3.775 1.475-1.275 0-2.5-0.5-3.525-1.575l0 0-2.075-2.2-0.1-0.075c-0.175-0.225-0.25-0.5-0.25-0.775 0-0.325 0.125-0.65 0.375-0.875l0.45-0.45-1.8-1.85c-0.15-0.175-0.25-0.4-0.25-0.625 0-0.5 0.4-0.9 0.9-0.9 0.25 0 0.475 0.1 0.65 0.275l1.8 1.85 3.1-2.975-1.8-1.85c-0.15-0.175-0.25-0.4-0.25-0.625 0-0.5 0.4-0.9 0.9-0.9 0.25 0 0.475 0.075 0.65 0.275l1.8 1.85 0.475-0.475c0.25-0.225 0.55-0.325 0.85-0.325 0.325 0 0.65 0.125 0.9 0.375l2.1 2.2c0.975 1 1.45 2.2 1.45 3.4 0 1.275-0.525 2.45-1.275 3.45 0.725 0.4 1.375 0.55 1.95 0.55 0.75 0 1.425-0.275 2.025-0.725 1.175-0.95 1.975-2.75 1.975-4.625 0-4.6-3.375-9.725-10.5-9.725-5.925 0-11.075 4.525-11.45 10.25-0.025 0.3-0.05 0.575-0.05 0.875 0 6 4.425 10.925 11 10.925 2.6 0 5.2-0.65 7-2.05 0.175-0.125 0.35-0.175 0.55-0.175 0.5 0 0.9 0.4 0.9 0.9 0 0.25-0.125 0.525-0.35 0.7-2.225 1.725-5.25 2.425-8.1 2.425-7.625 0-12.8-5.8-12.8-12.725 0-0.325 0.025-0.675 0.05-1 0.475-6.725 6.45-11.925 13.25-11.925zM12.375 17.7l1.65 1.725c0.625 0.675 1.35 1.075 2.275 1.075 0.1 0 0.175 0 0.275 0 0.875-0.075 1.85-0.55 2.725-1.4 0.825-0.8 1.55-1.875 1.55-3.05 0-0.725-0.275-1.45-0.95-2.15l-0.025-0.025-1.675-1.775-5.825 5.6z" />
  </svg>;
}

// N733.l, single-line path with middle ellipsis.
let viewerPathCanvas: CanvasRenderingContext2D | null;

const ViewerPath = ({ text }: { text: string }) => {
  const ref = useRef<HTMLSpanElement>(null);
  const [displayed, setDisplayed] = useState(text);
  const truncated = displayed !== text;
  // Switching the tooltip wrapper remounts the measured span.
  useLayoutEffect(() => {
    const element = ref.current!;
    const measure = () => {
      const width = element.clientWidth - 24;
      if (width <= 0) return;
      const style = window.getComputedStyle(element);
      viewerPathCanvas ??= document.createElement("canvas").getContext("2d");
      if (!viewerPathCanvas) { setDisplayed(text); return; }
      viewerPathCanvas.font = [style.fontStyle || "normal", style.fontVariant || "normal", style.fontWeight || "400", style.fontSize, style.fontFamily].join(" ");
      if (!text || viewerPathCanvas.measureText(text).width <= width) { setDisplayed(text); return; }
      const characters = Array.from(text);
      let start = 0, end = characters.length - 1, result = "…";
      while (start <= end) {
        const count = Math.floor((start + end) / 2);
        const suffix = Math.floor(count / 2);
        const candidate = `${characters.slice(0, count - suffix).join("")}…${characters.slice(characters.length - suffix).join("")}`;
        if (viewerPathCanvas.measureText(candidate).width <= width) { result = candidate; start = count + 1; }
        else end = count - 1;
      }
      setDisplayed(result);
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [text, truncated]);
  const path = <span ref={ref} className="mc-mcp-viewer-path">{displayed}</span>;
  return truncated ? <Tip content={text}>{path}</Tip> : path;
};

// 509236.9d5822ab29.js a281.y/C, wide file approval surface.
export function McpFileViewerApproval({ plugin, extension, path, icon, choose }: ViewerApproval) {
  const { formatMessage } = useI18n();
  return <div className="mc-mcp-viewer-approval">
    <div className="mc-mcp-approval-content">
      <ViewerIcon icon={icon} />
      <div className="mc-mcp-approval-detail">
        <h1>{formatMessage({ id: "fileViewer.allowExtension.title" }, { plugin, extension: "." + extension })}</h1>
        <ViewerPath text={path} />
      </div>
      <div className="mc-mcp-viewer-actions">
        <button type="button" onClick={() => choose("always")}>{formatMessage({ id: "fileViewer.alwaysAllow" })}</button>
        <button type="button" onClick={() => choose("once")}>{formatMessage({ id: "fileViewer.allowOnce" })}</button>
        <button type="button" onClick={() => choose("default")}>{formatMessage({ id: "fileViewer.openInViewer" }, { appName: "MiniCode" })}</button>
      </div>
    </div>
  </div>;
}
