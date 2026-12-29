import { useEffect, useRef } from "react";
import { BrandIcon } from "../components/BrandIcon";
import { synchronizeVisibleSpin } from "../components/loading-animation";
import { LoaderCircle } from "../lib/icons";
import { remoteGlobePath } from "../lib/remote-globe-path";
import "./BrowserTabIcon.css";

// Codex 49173 webview rPuO.d → lYng.L → om4X.A / WZfc.y.
// Only the favicon supplied by the browser is eligible. Never look up a
// visited hostname via a public favicon service or guess a brand from a title.
export function BrowserTabIcon({ title, loading, faviconUrl, size }: {
  title: string; loading: boolean; faviconUrl?: string; size: number;
}) {
  const spinner = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    if (loading && spinner.current) return synchronizeVisibleSpin(spinner.current);
  }, [loading]);
  return <span className="mc-browser-tab-icon" aria-hidden="true" data-loading={loading || undefined} style={{ width: size, height: size }}>
    <span className="mc-browser-tab-icon-clip">
      <BrandIcon value={title} size={size} inferBrand={false} iconUrl={faviconUrl} fallback="web"
        fallbackIcon={<svg viewBox="0 0 20 20" fill="currentColor"><path d={remoteGlobePath} /></svg>} />
    </span>
    {loading && <span className="mc-browser-tab-spinner" data-loading-indicator="" ref={spinner}>
      <LoaderCircle size={size} />
    </span>}
  </span>;
}
