import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ChevronDown, ChevronRight, FileCode2, Play, RefreshCcw, Terminal } from "../lib/icons";
import { useI18n } from "../i18n";
import { useAppStore } from "../stores";
import { useFocusTrap } from "../hooks/useFocusTrap";
import { appendOutputLog } from "../lib/output-channels";
import { isValidSpotlightReturnFocus, useSpotlightStore } from "./spotlight-store";
import {
  acknowledgeOverlayReturnFocus,
  clearOverlayReturnFocus,
  getOverlayReturnFocus,
} from "./CommandPaletteHandoff";
import { requestTerminalTaskCommand } from "../lib/workspace-tasks";
import {
  fetchWorkspaceTests,
  filterWorkspaceTestSuites,
  getWorkspaceTestFileState,
  runWorkspaceTest,
  subscribeWorkspaceTestResults,
  type TestFramework,
  type TestFrameworkFilter,
  type TestRunStatus,
  type WorkspaceTestSuite,
} from "../lib/workspace-tests";
import "./CommandPalette.css";
import "./UnifiedSearchDialog.css";

function statusDotColor(status: TestRunStatus | undefined): string {
  switch (status) {
    case "passed":
      return "var(--state-success, #22c55e)";
    case "failed":
    case "error":
    case "timeout":
      return "var(--state-danger, #ef4444)";
    case "running":
      return "var(--accent-primary)";
    case "skipped":
      return "var(--text-muted)";
    default:
      return "var(--border-strong, var(--text-muted))";
  }
}

export function TestExplorerPanel({
  active,
  onAfterNavigate,
  embedded = false,
}: {
  active: boolean;
  onAfterNavigate?: () => void;
  embedded?: boolean;
}) {
  const { t: tr } = useI18n();
  const workingDirectory = useAppStore((s) => s.workingDirectory);
  const openTerminal = useAppStore((s) => s.openTerminal);
  const openEditorFile = useAppStore((s) => s.openEditorFile);
  const inputRef = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState("");
  const [framework, setFramework] = useState<TestFrameworkFilter>("all");
  const [suites, setSuites] = useState<WorkspaceTestSuite[]>([]);
  const [truncated, setTruncated] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [, setResultEpoch] = useState(0);
  const [lastSummary, setLastSummary] = useState<{ label: string; status: TestRunStatus; durationMs: number; output: string } | null>(null);

  useEffect(() => {
    return subscribeWorkspaceTestResults(() => {
      setResultEpoch((prev) => prev + 1);
    });
  }, []);

  const loadSuites = useCallback(async () => {
    if (!workingDirectory) {
      setSuites([]);
      setTruncated(false);
      setError("");
      return;
    }
    setLoading(true);
    setError("");
    try {
      const result = await fetchWorkspaceTests(workingDirectory);
      setSuites(result.suites);
      setTruncated(result.truncated);
      setExpanded((prev) => {
        const next = { ...prev };
        for (const suite of result.suites.slice(0, 3)) {
          if (next[suite.path] === undefined) next[suite.path] = true;
        }
        return next;
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : tr("扫描工作区测试失败"));
      setSuites([]);
    } finally {
      setLoading(false);
    }
  }, [workingDirectory, tr]);

  useEffect(() => {
    if (!active) return;
    if (!embedded) {
      setQuery("");
      inputRef.current?.focus();
    }
    void loadSuites();
  }, [active, embedded, loadSuites]);

  const filtered = useMemo(
    () => filterWorkspaceTestSuites(suites, query, framework),
    [suites, query, framework],
  );
  const visibleCaseCount = useMemo(
    () => filtered.reduce((sum, suite) => sum + suite.cases.length, 0),
    [filtered],
  );

  if (!active) return null;

  const runInTerminal = (command: string) => {
    if (!command.trim()) return;
    appendOutputLog("Runtime", "info", `test: ${command}`);
    openTerminal();
    requestTerminalTaskCommand(command);
    onAfterNavigate?.();
  };

  const runStructured = async (fw: TestFramework, path: string, caseName?: string) => {
    if (!workingDirectory) return;
    const label = caseName ? `${path} :: ${caseName}` : path;
    appendOutputLog("Runtime", "info", `test: ${fw} ${label}`);
    try {
      const res = await runWorkspaceTest(workingDirectory, { framework: fw, path, caseName: caseName ?? null });
      const level = res.status === "passed" || res.status === "skipped" ? "info" : "error";
      appendOutputLog("Runtime", level, `${label}: ${res.status} (${res.duration_ms}ms)`);
      if (res.output) appendOutputLog("Runtime", level, res.output);
      setLastSummary({ label, status: res.status, durationMs: res.duration_ms, output: res.output });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      appendOutputLog("Runtime", "error", `${label}: ${message}`);
      setLastSummary({ label, status: "error", durationMs: 0, output: message });
    }
  };

  const openSourceLocation = (path: string, line?: number) => {
    openEditorFile(path, undefined, line ? { line, exact: true } : undefined);
    onAfterNavigate?.();
  };

  return (
    <div
      className={embedded ? "flex flex-col flex-1 min-h-0 overflow-hidden" : "contents"}
      data-testid={embedded ? "code-testing-sidebar" : undefined}
    >
      <div className="flex items-center gap-2 px-3 py-2 border-b" style={{ borderColor: "var(--border-subtle)" }}>
        <input
          ref={inputRef}
          autoFocus={!embedded}
          className="command-palette-input flex-1 border-0"
          placeholder={tr("搜索测试文件或用例...")}
          value={query}
          onChange={(event) => setQuery(event.target.value)}
        />
        <button
          type="button"
          className="mc-icon-button mc-icon-button-compact"
          aria-label={tr("刷新测试列表")}
          title={tr("刷新测试列表")}
          onClick={() => { void loadSuites(); }}
        >
          <RefreshCcw size={14} aria-hidden="true" />
        </button>
      </div>
      <div className="flex items-center justify-between gap-2 px-3 py-1.5 border-b text-xs" style={{ borderColor: "var(--border-subtle)", color: "var(--text-muted)" }}>
        <div className="inline-flex items-center gap-1" role="group" aria-label={tr("筛选测试框架")}>
          {(["all", "pytest", "vitest"] as const).map((item) => (
            <button
              key={item}
              type="button"
              className="px-2 py-0.5 rounded-[4px] border cursor-pointer"
              style={{
                borderColor: framework === item ? "var(--accent-primary)" : "var(--border-subtle)",
                background: framework === item ? "var(--accent-soft)" : "var(--surface-raised)",
                color: framework === item ? "var(--text-primary)" : "var(--text-secondary)",
              }}
              onClick={() => setFramework(item)}
            >
              {item === "all" ? tr("全部") : item}
            </button>
          ))}
        </div>
        <span>
          {tr("{v0} 套件 · {v1} 用例", { v0: filtered.length, v1: visibleCaseCount })}
          {truncated ? ` · ${tr("结果已截断")}` : ""}
        </span>
      </div>
      <div
        className={embedded ? "command-palette-listbox flex-1 min-h-0" : "command-palette-listbox"}
        role="tree"
        aria-label={tr("工作区测试列表")}
      >
        {loading ? (
          <div className="command-palette-state">{tr("正在扫描测试...")}</div>
        ) : error ? (
          <div className="command-palette-state" role="alert" style={{ color: "var(--state-danger)" }}>{error}</div>
        ) : filtered.length === 0 ? (
          <div className="command-palette-state">{tr("未检测到工作区测试")}</div>
        ) : (
          filtered.map((suite) => {
            const isExpanded = Boolean(query.trim()) || Boolean(expanded[suite.path]);
            const fileState = workingDirectory ? getWorkspaceTestFileState(workingDirectory, suite.path) : undefined;
            return (
              <div key={suite.path} role="treeitem" aria-expanded={isExpanded}>
                <div className="command-palette-option flex items-center gap-1.5">
                  <button
                    type="button"
                    className="inline-flex items-center justify-center border-0 bg-transparent p-0.5 cursor-pointer"
                    aria-label={isExpanded ? tr("折叠测试套件") : tr("展开测试套件")}
                    onClick={() => setExpanded((prev) => ({ ...prev, [suite.path]: !isExpanded }))}
                  >
                    {isExpanded ? <ChevronDown size={14} aria-hidden="true" /> : <ChevronRight size={14} aria-hidden="true" />}
                  </button>
                  <span
                    aria-hidden="true"
                    className="inline-block w-2 h-2 rounded-full shrink-0"
                    style={{ background: statusDotColor(fileState?.suiteStatus) }}
                  />
                  <button
                    type="button"
                    className="flex-1 min-w-0 text-left truncate border-0 bg-transparent p-0 cursor-pointer"
                    style={{ color: "var(--text-primary)", fontFamily: "var(--font-mono)" }}
                    title={suite.path}
                    onClick={() => setExpanded((prev) => ({ ...prev, [suite.path]: !isExpanded }))}
                  >
                    {suite.path}
                  </button>
                  <kbd className="mc-kbd" style={{ color: "var(--text-muted)" }}>{suite.framework}</kbd>
                  <button
                    type="button"
                    className="mc-icon-button mc-icon-button-compact"
                    aria-label={tr("打开测试文件 {v0}", { v0: suite.path })}
                    title={tr("打开测试文件 {v0}", { v0: suite.path })}
                    onClick={() => openSourceLocation(suite.path)}
                  >
                    <FileCode2 size={13} aria-hidden="true" />
                  </button>
                  <button
                    type="button"
                    className="mc-icon-button mc-icon-button-compact"
                    aria-label={tr("运行测试文件 {v0}", { v0: suite.path })}
                    title={tr("运行测试文件 {v0}", { v0: suite.path })}
                    onClick={() => { void runStructured(suite.framework, suite.path); }}
                  >
                    <Play size={13} aria-hidden="true" />
                  </button>
                  <button
                    type="button"
                    className="mc-icon-button mc-icon-button-compact"
                    aria-label={tr("在终端运行 {v0}", { v0: suite.path })}
                    title={tr("在终端运行 {v0}", { v0: suite.path })}
                    onClick={() => runInTerminal(suite.command)}
                  >
                    <Terminal size={12} aria-hidden="true" />
                  </button>
                </div>
                {isExpanded && suite.cases.map((tc) => {
                  const leaf = tc.name.includes(".") ? tc.name.split(".").pop() || tc.name : tc.name;
                  const caseState = fileState?.cases[tc.name] ?? fileState?.cases[leaf];
                  return (
                    <div
                      key={tc.id}
                      className="command-palette-option flex items-center gap-2 pl-8"
                      role="treeitem"
                    >
                      <span
                        aria-hidden="true"
                        className="inline-block w-2 h-2 rounded-full shrink-0"
                        style={{ background: statusDotColor(caseState?.status) }}
                      />
                      <button
                        type="button"
                        className="flex-1 min-w-0 text-left truncate border-0 bg-transparent p-0 cursor-pointer text-xs"
                        style={{ color: "var(--text-secondary)" }}
                        title={`${tc.name} (L${tc.line})`}
                        onClick={() => openSourceLocation(suite.path, tc.line)}
                      >
                        {tc.name}
                      </button>
                      {typeof caseState?.durationMs === "number" && (
                        <span className="text-[11px]" style={{ color: "var(--text-muted)", fontFamily: "var(--font-mono)" }}>
                          {caseState.durationMs}ms
                        </span>
                      )}
                      <span className="text-xs" style={{ color: "var(--text-muted)", fontFamily: "var(--font-mono)" }}>
                        L{tc.line}
                      </span>
                      <button
                        type="button"
                        className="mc-icon-button mc-icon-button-compact"
                        aria-label={tr("运行测试用例 {v0}", { v0: tc.name })}
                        title={tr("运行测试用例 {v0}", { v0: tc.name })}
                        onClick={() => { void runStructured(suite.framework, suite.path, tc.name); }}
                      >
                        <Play size={12} aria-hidden="true" />
                      </button>
                    </div>
                  );
                })}
              </div>
            );
          })
        )}
      </div>
      {lastSummary && (
        <div className="border-t px-3 py-2 text-xs" style={{ borderColor: "var(--border-subtle)", background: "var(--surface-sidebar)" }}>
          <div className="flex items-center justify-between gap-2 mb-1">
            <span className="truncate font-mono" style={{ color: "var(--text-primary)" }}>{lastSummary.label}</span>
            <span style={{ color: statusDotColor(lastSummary.status) }}>
              {lastSummary.status} · {lastSummary.durationMs}ms
            </span>
          </div>
          {lastSummary.output && (
            <pre
              className="max-h-24 overflow-auto m-0 p-1.5 rounded text-[11px]"
              style={{ background: "var(--surface-base)", color: "var(--text-secondary)", fontFamily: "var(--font-mono)" }}
            >
              {lastSummary.output.slice(-1600)}
            </pre>
          )}
        </div>
      )}
    </div>
  );
}

export function TestExplorerModal({
  open,
  onClose,
}: {
  open: boolean;
  onClose: () => void;
}) {
  const { t: tr } = useI18n();
  const returnFocusRef = useRef<HTMLElement | null>(null);
  returnFocusRef.current = open && typeof document !== "undefined"
    ? isValidSpotlightReturnFocus(getOverlayReturnFocus("testExplorer"))
    : null;
  const dialogRef = useFocusTrap(open, returnFocusRef);
  const inertedWorkbenchChatRef = useRef<HTMLElement | null>(null);

  // Runs synchronously in commit before useFocusTrap's passive cleanup so a
  // stale #workbench-main-chat focus cannot be restored when TestExplorerModal
  // closes while workbench owns input.
  useLayoutEffect(() => {
    if (!open) return;
    acknowledgeOverlayReturnFocus("testExplorer");
    if (dialogRef.current && !dialogRef.current.contains(document.activeElement)) {
      dialogRef.current.focus({ preventScroll: true });
    }
    return () => {
      const chat = document.getElementById("workbench-main-chat");
      if (chat && chat.dataset.inputSurface === "workbench" && !chat.inert) {
        chat.inert = true;
        inertedWorkbenchChatRef.current = chat;
      }
      if (returnFocusRef.current && !isValidSpotlightReturnFocus(returnFocusRef.current)) {
        returnFocusRef.current = null;
      }
    };
  }, [dialogRef, open]);
  // Declared after useFocusTrap so its cleanup runs right after focus restore.
  useEffect(() => {
    if (!open) return;
    return () => {
      returnFocusRef.current = null;
      const state = useAppStore.getState();
      if (!state.testExplorerOpen) clearOverlayReturnFocus("testExplorer");
      const chat = inertedWorkbenchChatRef.current;
      inertedWorkbenchChatRef.current = null;
      if (!chat || !chat.isConnected || chat.hidden) return;
      const overlayStillOpen = state.commandPaletteOpen || state.quickOpenVisible
        || state.shortcutsHelpOpen || state.liveArtifactsOpen || state.taskRunnerOpen
        || state.testExplorerOpen || state.pullRequestsOpen || useSpotlightStore.getState().open;
      if (!overlayStillOpen) chat.inert = false;
    };
  }, [open]);

  if (!open) return null;

  return (
    <div className="overlay-backdrop unified-search-backdrop" onClick={onClose}>
      <div
        ref={dialogRef}
        className="modal-content command-palette-surface unified-search-dialog"
        role="dialog"
        aria-modal="true"
        aria-label={tr("测试资源管理器")}
        tabIndex={-1}
        onClick={(event) => event.stopPropagation()}
        onKeyDown={(event) => {
          if (event.key === "Escape") {
            event.preventDefault();
            event.stopPropagation();
            onClose();
          }
        }}
      >
        <TestExplorerPanel active={open} onAfterNavigate={onClose} />
      </div>
    </div>
  );
}
