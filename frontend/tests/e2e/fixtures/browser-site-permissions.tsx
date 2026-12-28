import React, { useState } from "react";
import { createRoot } from "react-dom/client";
import "../../../src/styles/tokens.css";
import "../../../src/reset.css";
import "../../../src/styles/z-index.css";
import "../../../src/panels/BrowserPanel.css";
import { BrowserSiteInfo } from "../../../src/panels/BrowserPageActions";

function SiteInfoPanel() {
  const [anchor, setAnchor] = useState<HTMLButtonElement | null>(null);
  return <div className="mc-browser-panel" style={{ height: "100%" }}>
    <div className="mc-browser-tabs" />
    <div className="mc-browser-toolbar">
      <button onClick={event => setAnchor(event.currentTarget)}>站点信息</button>
    </div>
    {anchor && <BrowserSiteInfo anchor={anchor} conversationId="local" tabId="index"
      url={location.href} onClose={() => setAnchor(null)} />}
  </div>;
}

createRoot(document.getElementById("root")!).render(<SiteInfoPanel />);
