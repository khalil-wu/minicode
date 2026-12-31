import React from "react";
import ReactDOM from "react-dom/client";
import { App } from "./App";
import { ChunkErrorBoundary } from "./shell/ChunkErrorBoundary";
import { isDesktop, miniQuickChatDesktop } from "./desktop/runtime";
import { startUpdateActivityMirror } from "./desktop/update-activity-mirror";
import { initializeWindowNavigation } from "./desktop/window-navigation";
import "./styles/fonts.css";
import "./styles/tokens.css";
import "./styles/high-contrast.css";
import "./reset.css";
import "./styles/components.css";     // 🎨 Reusable components
import "./styles/shared-controls.css";
import "./styles/animations.css";
import "./styles/utilities.css";
import "./styles/z-index.css";
import "./components/Tooltip.css";
import "./styles/breakpoints.css";  // 🆕 Responsive breakpoints
import "./agent-loop/styles/agent-loop.css";  // Agent-loop owner
import "./composer/composer.css";               // Composer owner
import "./shell/shell.css";                     // Shell/header/sidebar/layout owner
import "./styles/ui-polish.css";                // Canonical final typography and surface layer
import "./styles/aura.css";                     // Brand color, particles and glass

// The Mini Quick Chat entry can preload shared application modules. Its own
// renderer and narrow preload bridge own that window's startup.
if (!miniQuickChatDesktop()) {
  document.documentElement.setAttribute("data-minicode-window-type", isDesktop() ? "electron" : "web");

  initializeWindowNavigation();
  startUpdateActivityMirror();

  ReactDOM.createRoot(document.getElementById("root")!).render(
    <React.StrictMode>
      <ChunkErrorBoundary>
        <App />
      </ChunkErrorBoundary>
    </React.StrictMode>,
  );
}
