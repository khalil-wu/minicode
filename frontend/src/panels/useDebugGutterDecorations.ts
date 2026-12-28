/**
 * Live DAP breakpoint and paused-frame decorations for Monaco editor files.
 */
import { useEffect, useState } from "react";
import { toWorkspaceRelativePath } from "./useGitGutterDecorations";
import { scanLocalTestCases } from "../lib/workspace-tests";
import {
  getActiveDebugSession,
  getFileDebugBreakpoints,
  subscribeWorkspaceDebug,
  syncDebugBreakpoints,
  toggleDebugBreakpoint,
} from "../lib/workspace-debug";
import { useI18n } from "../i18n";

interface UseDebugGutterDecorationsArgs {
  editorRef: {
    current: {
      createDecorationsCollection?: (decorations: unknown[]) => { set: (d: unknown[]) => void; clear: () => void };
      onMouseDown?: (listener: (event: { target?: { type?: number; position?: { lineNumber?: number } | null } }) => void) => { dispose: () => void } | void;
    } | null;
  };
  path: string | undefined;
  content: string | undefined;
  readOnly: boolean;
  workingDirectory: string;
  editorEpoch: number;
  enabled: boolean;
}

export function useDebugGutterDecorations({
  editorRef,
  path,
  content,
  readOnly,
  workingDirectory,
  editorEpoch,
  enabled,
}: UseDebugGutterDecorationsArgs) {
  const { t: tr } = useI18n();
  const [debugEpoch, setDebugEpoch] = useState(0);
  const relativePath = path && workingDirectory ? toWorkspaceRelativePath(path, workingDirectory) : null;

  useEffect(() => {
    return subscribeWorkspaceDebug(() => {
      setDebugEpoch((prev) => prev + 1);
    });
  }, []);

  useEffect(() => {
    const editor = editorRef.current;
    const create = editor?.createDecorationsCollection?.bind(editor);
    if (!enabled || readOnly || !editor || !create || !relativePath) {
      return;
    }

    const bps = getFileDebugBreakpoints(workingDirectory, relativePath);
    const session = workingDirectory ? getActiveDebugSession(workingDirectory) : null;
    const stoppedFrame = session?.status === "paused" ? session.stack_frames[0] : undefined;
    const stoppedHere = Boolean(
      stoppedFrame && stoppedFrame.path.replace(/\\/g, "/").replace(/^\/+/, "") === relativePath,
    );

    const decorations: unknown[] = bps.map((line) => ({
      range: { startLineNumber: line, startColumn: 1, endLineNumber: line, endColumn: 1 },
      options: {
        isWholeLine: false,
        glyphMarginClassName: "mc-debug-breakpoint",
        glyphMarginHoverMessage: { value: `${tr("断点")} (L${line})` },
      },
    }));

    if (stoppedHere && stoppedFrame) {
      decorations.push({
        range: {
          startLineNumber: stoppedFrame.line,
          startColumn: 1,
          endLineNumber: stoppedFrame.line,
          endColumn: 1,
        },
        options: {
          isWholeLine: true,
          className: "mc-debug-stopped-line",
          glyphMarginClassName: "mc-debug-stopped-glyph",
          overviewRuler: { color: "var(--accent-primary)", position: 4 },
        },
      });
    }

    const collection = create(decorations);

    const mouseDisposable = editor.onMouseDown?.((event) => {
      // Monaco MouseTargetType.GUTTER_GLYPH_MARGIN === 2
      if (event.target?.type !== 2) return;
      const lineNumber = event.target.position?.lineNumber;
      if (!lineNumber) return;

      // Defer to test-runner gutter on discovered test case lines.
      const testScan = content !== undefined ? scanLocalTestCases(relativePath, content) : null;
      if (testScan?.cases.some((tc) => tc.line === lineNumber)) return;

      const updated = toggleDebugBreakpoint(workingDirectory, relativePath, lineNumber);
      const currentSession = workingDirectory ? getActiveDebugSession(workingDirectory) : null;
      if (currentSession && (currentSession.status === "paused" || currentSession.status === "running")) {
        void syncDebugBreakpoints(workingDirectory, currentSession.session_id, relativePath, updated).catch(() => {});
      }
    });

    return () => {
      collection.clear();
      if (mouseDisposable && typeof mouseDisposable.dispose === "function") {
        mouseDisposable.dispose();
      }
    };
  }, [editorRef, enabled, readOnly, relativePath, content, workingDirectory, editorEpoch, debugEpoch, tr]);
}
