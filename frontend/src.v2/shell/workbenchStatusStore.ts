import { create } from "zustand";

export interface WorkbenchEditorStatusSnapshot {
  fileName: string;
  filePath: string;
  dirty: boolean;
  readOnly: boolean;
  cursorText: string;
  canGoToLine: boolean;
  onGoToLine?: () => void;
  canGoBack?: boolean;
  canGoForward?: boolean;
  indentLabel: string;
  encoding: string;
  eol: "LF" | "CRLF" | "";
  onToggleEol?: () => void;
  languageLabel: string;
  saveStatus: "idle" | "saved" | "error";
  errorCount: number;
  warningCount: number;
  predictionLabel: string;
  predictionPending: boolean;
  predictionError: boolean;
  onTriggerPrediction?: () => void;
}

interface WorkbenchStatusState {
  globalStatusBarMounted: boolean;
  editorSnapshot: WorkbenchEditorStatusSnapshot | null;
}

export const useWorkbenchStatusStore = create<WorkbenchStatusState>(() => ({
  globalStatusBarMounted: false,
  editorSnapshot: null,
}));

export function setGlobalStatusBarMounted(mounted: boolean): void {
  useWorkbenchStatusStore.setState({ globalStatusBarMounted: mounted });
}

export function publishWorkbenchEditorStatus(snapshot: WorkbenchEditorStatusSnapshot | null): void {
  useWorkbenchStatusStore.setState({ editorSnapshot: snapshot });
}
