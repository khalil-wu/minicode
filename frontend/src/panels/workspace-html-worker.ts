import { initialize } from "monaco-editor/internal/common/initialize.js";
import { WorkspaceHTMLWorker } from "./workspace-html-service";

self.onmessage = () => {
  initialize((context, createData) => new WorkspaceHTMLWorker(context, createData));
};
