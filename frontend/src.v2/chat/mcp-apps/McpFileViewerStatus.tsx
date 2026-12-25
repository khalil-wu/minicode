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
