/**
 * Live test runner glyph-margin decorations for pytest and Vitest files in Monaco.
 *
 * Scans the active buffer with `scanLocalTestCases`, reflects live pass/fail/
 * running states from `workspace-tests`, and runs individual cases on gutter click.
 */
import { useEffect, useState } from "react";
import { appendOutputLog } from "../lib/output-channels";
import { pushToast } from "../overlays/ToastContainer";
import { toWorkspaceRelativePath } from "./useGitGutterDecorations";
import {
  getWorkspaceTestFileState,
  runWorkspaceTest,
  scanLocalTestCases,
  subscribeWorkspaceTestResults,
  type TestRunStatus,
} from "../lib/workspace-tests";
import { useI18n } from "../i18n";

const TEST_GUTTER_CLASS: Record<TestRunStatus, string> = {
  idle: "mc-test-gutter-idle",
  running: "mc-test-gutter-running",
  passed: "mc-test-gutter-passed",
  failed: "mc-test-gutter-failed",
  skipped: "mc-test-gutter-skipped",
  error: "mc-test-gutter-failed",
  timeout: "mc-test-gutter-failed",
};

interface UseTestGutterDecorationsArgs {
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

export function useTestGutterDecorations({
  editorRef,
  path,
  content,
  readOnly,
  workingDirectory,
  editorEpoch,
  enabled,
}: UseTestGutterDecorationsArgs) {
  const { t: tr } = useI18n();
  const [resultEpoch, setResultEpoch] = useState(0);
  const relativePath = path && workingDirectory ? toWorkspaceRelativePath(path, workingDirectory) : null;

  useEffect(() => {
    return subscribeWorkspaceTestResults(() => {
      setResultEpoch((prev) => prev + 1);
    });
  }, []);

  useEffect(() => {
    const editor = editorRef.current;
    const create = editor?.createDecorationsCollection?.bind(editor);
    if (!enabled || readOnly || !editor || !create || !relativePath || content === undefined) {
      return;
    }

    const scanned = scanLocalTestCases(relativePath, content);
    if (!scanned || scanned.cases.length === 0) {
      return;
    }

    const fileState = getWorkspaceTestFileState(workingDirectory, relativePath);
    const decorations = scanned.cases.map((tc) => {
      const leaf = tc.name.includes(".") ? tc.name.split(".").pop() || tc.name : tc.name;
      const caseState = fileState?.cases[tc.name] ?? fileState?.cases[leaf];
      const status: TestRunStatus = caseState?.status ?? "idle";
      const statusLabel = status === "passed"
        ? tr("通过")
        : status === "failed" || status === "error" || status === "timeout"
          ? tr("失败")
          : status === "running"
            ? tr("运行中")
            : status === "skipped"
              ? tr("已跳过")
              : tr("未运行");
      const durationText = typeof caseState?.durationMs === "number" ? ` (${caseState.durationMs}ms)` : "";
      return {
        range: {
          startLineNumber: tc.line,
          startColumn: 1,
          endLineNumber: tc.line,
          endColumn: 1,
        },
        options: {
          isWholeLine: false,
          glyphMarginClassName: `mc-test-gutter-icon ${TEST_GUTTER_CLASS[status]}`,
          glyphMarginHoverMessage: {
            value: `${tc.name} — ${statusLabel}${durationText}\n${tr("点击运行此测试用例")}`,
          },
        },
      };
    });

    const collection = create(decorations);

    // Monaco MouseTargetType.GUTTER_GLYPH_MARGIN === 2
    const mouseDisposable = editor.onMouseDown?.((event) => {
      if (event.target?.type !== 2) return;
      const lineNumber = event.target.position?.lineNumber;
      if (!lineNumber) return;
      const matched = scanned.cases.find((item) => item.line === lineNumber);
      if (!matched) return;
      appendOutputLog("Runtime", "info", `test: ${scanned.framework} ${relativePath} :: ${matched.name}`);
      void runWorkspaceTest(workingDirectory, {
        framework: scanned.framework,
        path: relativePath,
        caseName: matched.name,
      })
        .then((res) => {
          const level = res.status === "passed" || res.status === "skipped" ? "info" : "error";
          appendOutputLog("Runtime", level, `${relativePath} (${matched.name}): ${res.status} (${res.duration_ms}ms)`);
          if (res.output) appendOutputLog("Runtime", level, res.output);
        })
        .catch((err) => {
          pushToast(err instanceof Error ? err.message : String(err), "error");
        });
    });

    return () => {
      collection.clear();
      if (mouseDisposable && typeof mouseDisposable.dispose === "function") {
        mouseDisposable.dispose();
      }
    };
  }, [editorRef, enabled, readOnly, relativePath, content, workingDirectory, editorEpoch, resultEpoch, tr]);
}
