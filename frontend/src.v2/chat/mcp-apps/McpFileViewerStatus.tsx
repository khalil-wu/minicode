import { useI18n } from "../../i18n";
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

export interface ViewerApproval {
  plugin: string;
  extension: string;
  path: string;
  icon?: string;
  choose: (choice: "always" | "once" | "default") => void;
}

// 509236.9d5822ab29.js a281.y/C, wide file approval surface.
export function McpFileViewerApproval({ plugin, extension, path, icon, choose }: ViewerApproval) {
  const { formatMessage } = useI18n();
  return <div className="mc-mcp-viewer-recovery">
    <div className="mc-mcp-viewer-content mc-mcp-viewer-approval">
      <div className="mc-mcp-viewer-art">
        {icon?.startsWith("data:image/") && <img src={icon} alt="" draggable={false} />}
      </div>
      <h1>{formatMessage({ id: "fileViewer.allowExtension.title" }, { plugin, extension: "." + extension })}</h1>
      <div className="mc-mcp-viewer-path">{path}</div>
      <div className="mc-mcp-viewer-actions">
        <button type="button" onClick={() => choose("always")}>{formatMessage({ id: "fileViewer.alwaysAllow" })}</button>
        <button type="button" onClick={() => choose("once")}>{formatMessage({ id: "fileViewer.allowOnce" })}</button>
        <button type="button" onClick={() => choose("default")}>{formatMessage({ id: "fileViewer.openInViewer" }, { appName: "MiniCode" })}</button>
      </div>
    </div>
  </div>;
}
