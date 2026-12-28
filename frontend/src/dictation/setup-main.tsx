import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { dictationSetupRuntime } from "../desktop/dictation-runtime";
import { DictationSetupApp } from "./DictationSetupWindow";
import "../styles/tokens.css";
import "../reset.css";
import "./DictationSetupWindow.css";

const runtime = dictationSetupRuntime()!;
document.documentElement.setAttribute("data-minicode-window-type", "electron");
createRoot(document.getElementById("root")!).render(<StrictMode>
  <DictationSetupApp runtime={runtime} />
</StrictMode>);
