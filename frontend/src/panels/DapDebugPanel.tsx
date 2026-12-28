import { useEffect, useRef, useState } from "react";
import { ArrowDown, ArrowRight, ArrowUp, Bug, ChevronDown, ChevronRight, PencilLine, Play, Square, Trash2, X } from "../lib/icons";
import { useI18n } from "../i18n";
import { useAppStore } from "../stores";
import { workspaceRootsEqual } from "../lib/workspace-path";
import { toWorkspaceRelativePath } from "./useGitGutterDecorations";
import {
  clearWorkspaceDebugBreakpoints,
  evaluateDebugExpression,
  fetchChildVariables,
  fetchDebugSessionSnapshot,
  fetchFrameVariables,
  getActiveDebugSession,
  getFileBreakpointConditions,
  getFileDebugBreakpoints,
  launchDebugSession,
  listWorkspaceDebugBreakpoints,
  sendDebugControlAction,
  setDebugBreakpointCondition,
  subscribeWorkspaceDebug,
  syncDebugBreakpoints,
  toggleDebugBreakpoint,
  type DebugControlAction,
  type DebugSessionSnapshot,
  type DebugVariable,
} from "../lib/workspace-debug";
import { pushToast } from "../overlays/ToastContainer";

function VariableTreeRow({
  variable,
  depth,
  workingDirectory,
  sessionId,
  childrenByRef,
  expandedRefs,
  onToggleExpand,
}: {
  variable: DebugVariable;
  depth: number;
  workingDirectory: string;
  sessionId: string | undefined;
  childrenByRef: Record<number, DebugVariable[]>;
  expandedRefs: Record<number, boolean>;
  onToggleExpand: (ref: number) => void;
}) {
  const ref = Number(variable.variablesReference || 0);
  const expandable = ref > 0 && Boolean(sessionId);
  const expanded = expandable && Boolean(expandedRefs[ref]);
  const children = expandable ? childrenByRef[ref] : undefined;

  return (
    <div>
      <div className="flex items-center gap-1 truncate" style={{ paddingLeft: depth * 12 }}>
        {expandable ? (
          <button
            type="button"
            className="inline-flex items-center justify-center border-0 bg-transparent p-0 cursor-pointer shrink-0"
            style={{ color: "var(--text-muted)" }}
            onClick={() => onToggleExpand(ref)}
            aria-label={variable.name}
          >
            {expanded ? <ChevronDown size={11} /> : <ChevronRight size={11} />}
          </button>
        ) : (
          <span className="inline-block w-[11px] shrink-0" />
        )}
        <span className="truncate">
          <span style={{ color: "var(--accent-primary)" }}>{variable.name}</span>
          <span style={{ color: "var(--text-muted)" }}> ({variable.type}) = </span>
          <span>{variable.value}</span>
        </span>
      </div>
      {expanded && children && children.map((child, idx) => (
        <VariableTreeRow
          key={`${ref}:${child.name}:${idx}`}
          variable={child}
          depth={depth + 1}
          workingDirectory={workingDirectory}
          sessionId={sessionId}
          childrenByRef={childrenByRef}
          expandedRefs={expandedRefs}
          onToggleExpand={onToggleExpand}
        />
      ))}
    </div>
  );
}

export function DapDebugPanel() {
  const { t: tr } = useI18n();
  const workingDirectory = useAppStore((s) => s.workingDirectory);
  const activeEditorPath = useAppStore((s) => s.activeEditorPath);
  const openEditorFile = useAppStore((s) => s.openEditorFile);

  const [program, setProgram] = useState("");
  const [argsInput, setArgsInput] = useState("");
  const [stopOnEntry, setStopOnEntry] = useState(false);
  const [evalInput, setEvalInput] = useState("");
  const [evalOutput, setEvalOutput] = useState("");
  const [busy, setBusy] = useState(false);
  const [selectedFrameId, setSelectedFrameId] = useState<number | null>(null);
  const [frameVarsOverride, setFrameVarsOverride] = useState<DebugVariable[] | null>(null);
  const [expandedRefs, setExpandedRefs] = useState<Record<number, boolean>>({});
  const [childrenByRef, setChildrenByRef] = useState<Record<number, DebugVariable[]>>({});
  const [editingCondKey, setEditingCondKey] = useState<string | null>(null);
  const [condDraft, setCondDraft] = useState("");
  const [, setEpoch] = useState(0);
  const prevWorkspaceRef = useRef(workingDirectory);

  const session: DebugSessionSnapshot | null = workingDirectory ? getActiveDebugSession(workingDirectory) : null;
  const breakpoints = workingDirectory ? listWorkspaceDebugBreakpoints(workingDirectory) : {};

  useEffect(() => {
    return subscribeWorkspaceDebug(() => {
      setEpoch((prev) => prev + 1);
    });
  }, []);

  useEffect(() => {
    const workspaceChanged = !workspaceRootsEqual(prevWorkspaceRef.current, workingDirectory);
    if (workspaceChanged) {
      prevWorkspaceRef.current = workingDirectory;
      setEvalOutput("");
      setBusy(false);
      setSelectedFrameId(null);
      setFrameVarsOverride(null);
      setExpandedRefs({});
      setChildrenByRef({});
      setEditingCondKey(null);
      setCondDraft("");
    }
    const rel = activeEditorPath && workingDirectory ? toWorkspaceRelativePath(activeEditorPath, workingDirectory) : null;
    const pyRel = rel && rel.endsWith(".py") ? rel : "";
    if (workspaceChanged) {
      setProgram(session?.program || pyRel);
    } else if (pyRel) {
      setProgram((prev) => prev || pyRel);
    }
  }, [activeEditorPath, workingDirectory, session?.program]);

  useEffect(() => {
    if (!workingDirectory || !session || (session.status !== "running" && session.status !== "starting")) {
      return;
    }
    const capturedWorkspace = workingDirectory;
    const capturedSessionId = session.session_id;
    let cancelled = false;
    const timer = window.setInterval(() => {
      if (cancelled || !workspaceRootsEqual(useAppStore.getState().workingDirectory, capturedWorkspace)) {
        return;
      }
      void fetchDebugSessionSnapshot(capturedWorkspace, capturedSessionId).catch(() => {});
    }, 400);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [workingDirectory, session?.session_id, session?.status]);

  useEffect(() => {
    const top = session?.status === "paused" ? session.stack_frames[0] : undefined;
    setSelectedFrameId(top?.id ?? null);
    setFrameVarsOverride(null);
    setExpandedRefs({});
    setChildrenByRef({});
    if (workingDirectory && top?.path && workspaceRootsEqual(useAppStore.getState().workingDirectory, workingDirectory)) {
      openEditorFile(top.path, undefined, { line: top.line, exact: true });
    }
  }, [workingDirectory, session?.session_id, session?.status, session?.stack_frames?.[0]?.id, session?.stack_frames?.[0]?.path, session?.stack_frames?.[0]?.line, openEditorFile]);

  const handleLaunch = async () => {
    if (!workingDirectory) return;
    const capturedWorkspace = workingDirectory;
    const target = program.trim() || (activeEditorPath ? toWorkspaceRelativePath(activeEditorPath, capturedWorkspace) ?? "" : "");
    if (!target) {
      pushToast(tr("请先输入或打开需要调试的 Python 脚本路径"), "error");
      return;
    }
    setBusy(true);
    setEvalOutput("");
    try {
      const parsedArgs = argsInput.trim() ? argsInput.trim().split(/\s+/) : [];
      await launchDebugSession(capturedWorkspace, { program: target, args: parsedArgs, stopOnEntry });
    } catch (error) {
      if (workspaceRootsEqual(useAppStore.getState().workingDirectory, capturedWorkspace)) {
        pushToast(error instanceof Error ? error.message : String(error), "error");
      }
    } finally {
      if (workspaceRootsEqual(useAppStore.getState().workingDirectory, capturedWorkspace)) {
        setBusy(false);
      }
    }
  };

  const handleControl = async (action: DebugControlAction) => {
    if (!workingDirectory || !session) return;
    const capturedWorkspace = workingDirectory;
    const capturedSessionId = session.session_id;
    setBusy(true);
    try {
      await sendDebugControlAction(capturedWorkspace, capturedSessionId, action);
    } catch (error) {
      if (workspaceRootsEqual(useAppStore.getState().workingDirectory, capturedWorkspace)) {
        pushToast(error instanceof Error ? error.message : String(error), "error");
      }
    } finally {
      if (workspaceRootsEqual(useAppStore.getState().workingDirectory, capturedWorkspace)) {
        setBusy(false);
      }
    }
  };

  const handleSelectFrame = async (frameId: number, path: string, line: number) => {
    setSelectedFrameId(frameId);
    setExpandedRefs({});
    setChildrenByRef({});
    if (path) {
      openEditorFile(path, undefined, { line, exact: true });
    }
    if (!workingDirectory || !session || session.status !== "paused") return;
    if (frameId === session.stack_frames[0]?.id) {
      setFrameVarsOverride(null);
      return;
    }
    const capturedWorkspace = workingDirectory;
    const capturedSessionId = session.session_id;
    try {
      const vars = await fetchFrameVariables(capturedWorkspace, capturedSessionId, frameId);
      if (workspaceRootsEqual(useAppStore.getState().workingDirectory, capturedWorkspace)
        && getActiveDebugSession(capturedWorkspace)?.session_id === capturedSessionId) {
        setFrameVarsOverride(vars);
      }
    } catch (error) {
      if (workspaceRootsEqual(useAppStore.getState().workingDirectory, capturedWorkspace)) {
        pushToast(error instanceof Error ? error.message : String(error), "error");
      }
    }
  };

  const handleToggleVariable = async (ref: number) => {
    if (!workingDirectory || !session || ref <= 0) return;
    const nextOpen = !expandedRefs[ref];
    setExpandedRefs((prev) => ({ ...prev, [ref]: nextOpen }));
    if (nextOpen && !childrenByRef[ref]) {
      const capturedWorkspace = workingDirectory;
      const capturedSessionId = session.session_id;
      try {
        const items = await fetchChildVariables(capturedWorkspace, capturedSessionId, ref);
        if (workspaceRootsEqual(useAppStore.getState().workingDirectory, capturedWorkspace)
          && getActiveDebugSession(capturedWorkspace)?.session_id === capturedSessionId) {
          setChildrenByRef((prev) => ({ ...prev, [ref]: items }));
        }
      } catch (error) {
        if (workspaceRootsEqual(useAppStore.getState().workingDirectory, capturedWorkspace)) {
          pushToast(error instanceof Error ? error.message : String(error), "error");
        }
      }
    }
  };

  const handleEvaluate = async () => {
    if (!workingDirectory || !session || !evalInput.trim()) return;
    const capturedWorkspace = workingDirectory;
    const capturedSessionId = session.session_id;
    try {
      const res = await evaluateDebugExpression(
        capturedWorkspace,
        capturedSessionId,
        evalInput.trim(),
        selectedFrameId ?? session.stack_frames[0]?.id ?? null,
      );
      if (workspaceRootsEqual(useAppStore.getState().workingDirectory, capturedWorkspace)
        && getActiveDebugSession(capturedWorkspace)?.session_id === capturedSessionId) {
        setEvalOutput(`${res.result}${res.type ? ` (${res.type})` : ""}`);
      }
    } catch (error) {
      if (workspaceRootsEqual(useAppStore.getState().workingDirectory, capturedWorkspace)) {
        setEvalOutput(error instanceof Error ? error.message : String(error));
      }
    }
  };

  const canStep = Boolean(session && session.status === "paused" && !busy);
  const canStop = Boolean(session && (session.status === "paused" || session.status === "running") && !busy);
  const visibleVariables = frameVarsOverride ?? session?.variables ?? [];

  return (
    <div className="mc-dap-panel">
      <div className="mc-dap-toolbar">
        <span className="mc-dap-brand">
          <Bug size={13} aria-hidden="true" />
          DAP
        </span>
        <input
          type="text"
          className="mc-dap-input mc-dap-program-input"
          placeholder={tr("脚本路径（如 app.py）")}
          aria-label={tr("调试脚本路径")}
          value={program}
          onChange={(e) => setProgram(e.target.value)}
        />
        <input
          type="text"
          className="mc-dap-input mc-dap-args-input"
          placeholder={tr("参数（可选）")}
          aria-label={tr("调试参数")}
          value={argsInput}
          onChange={(e) => setArgsInput(e.target.value)}
        />
        <label className="mc-dap-checkbox">
          <input
            type="checkbox"
            checked={stopOnEntry}
            onChange={(e) => setStopOnEntry(e.target.checked)}
          />
          {tr("首行暂停")}
        </label>
        <button
          type="button"
          className="mc-dap-launch-btn"
          disabled={busy || !workingDirectory}
          onClick={() => { void handleLaunch(); }}
        >
          <Play size={12} aria-hidden="true" />
          {tr("启动调试")}
        </button>
        <div className="mc-dap-step-controls">
          <button
            type="button"
            className="mc-icon-button mc-icon-button-compact"
            title={tr("继续")}
            aria-label={tr("继续")}
            disabled={!canStep}
            onClick={() => { void handleControl("continue"); }}
          >
            <Play size={13} aria-hidden="true" />
          </button>
          <button
            type="button"
            className="mc-icon-button mc-icon-button-compact"
            title={tr("单步跳过")}
            aria-label={tr("单步跳过")}
            disabled={!canStep}
            onClick={() => { void handleControl("next"); }}
          >
            <ArrowRight size={13} aria-hidden="true" />
          </button>
          <button
            type="button"
            className="mc-icon-button mc-icon-button-compact"
            title={tr("步入")}
            aria-label={tr("步入")}
            disabled={!canStep}
            onClick={() => { void handleControl("stepIn"); }}
          >
            <ArrowDown size={13} aria-hidden="true" />
          </button>
          <button
            type="button"
            className="mc-icon-button mc-icon-button-compact"
            title={tr("步出")}
            aria-label={tr("步出")}
            disabled={!canStep}
            onClick={() => { void handleControl("stepOut"); }}
          >
            <ArrowUp size={13} aria-hidden="true" />
          </button>
          <button
            type="button"
            className="mc-icon-button mc-icon-button-compact"
            title={tr("停止调试")}
            aria-label={tr("停止调试")}
            disabled={!canStop}
            onClick={() => { void handleControl("terminate"); }}
          >
            <Square size={12} aria-hidden="true" />
          </button>
        </div>
        {session && (
          <span className="mc-dap-status" data-paused={session.status === "paused" ? "true" : undefined}>
            [{session.status}{session.stop_reason ? ` · ${session.stop_reason}` : ""}]
          </span>
        )}
      </div>

      <div className="mc-dap-sections">
        <details open className="mc-dap-section">
          <summary className="mc-dap-section-header">
            <span>{tr("断点")}</span>
            {Object.keys(breakpoints).length > 0 && workingDirectory && (
              <button
                type="button"
                className="mc-icon-button mc-icon-button-compact"
                title={tr("清空断点")}
                aria-label={tr("清空断点")}
                onClick={(event) => {
                  event.preventDefault();
                  event.stopPropagation();
                  const files = Object.keys(breakpoints);
                  clearWorkspaceDebugBreakpoints(workingDirectory);
                  if (session && (session.status === "paused" || session.status === "running")) {
                    for (const file of files) {
                      void syncDebugBreakpoints(workingDirectory, session.session_id, file, []).catch(() => {});
                    }
                  }
                }}
              >
                <Trash2 size={11} aria-hidden="true" />
              </button>
            )}
          </summary>
          <div className="mc-dap-section-body">
          {Object.keys(breakpoints).length === 0 ? (
            <div className="mc-dap-muted">{tr("点击行号旁或按 F9 设置断点")}</div>
          ) : (
            Object.entries(breakpoints).flatMap(([file, lines]) => {
              const conds = workingDirectory ? getFileBreakpointConditions(workingDirectory, file) : {};
              return lines.map((ln) => {
                const bpKey = `${file}:${ln}`;
                const cond = conds[ln] || "";
                return (
                  <div key={bpKey} className="flex flex-col gap-0.5 py-0.5 font-mono">
                    <div className="flex items-center justify-between gap-1">
                      <button
                        type="button"
                        className="text-left truncate border-0 bg-transparent p-0 cursor-pointer flex-1 min-w-0"
                        style={{ color: "var(--text-primary)" }}
                        onClick={() => openEditorFile(file, undefined, { line: ln, exact: true })}
                      >
                        {file}:{ln}{cond ? ` [${cond}]` : ""}
                      </button>
                      <button
                        type="button"
                        className="mc-dap-row-action"
                        aria-label={tr("设置条件")}
                        title={tr("设置条件")}
                        onClick={() => {
                          setEditingCondKey((prev) => (prev === bpKey ? null : bpKey));
                          setCondDraft(cond);
                        }}
                      >
                        <PencilLine size={11} aria-hidden="true" />
                      </button>
                      <button
                        type="button"
                        className="mc-dap-row-action"
                        aria-label={bpKey}
                        title={bpKey}
                        onClick={() => {
                          if (!workingDirectory) return;
                          const updated = toggleDebugBreakpoint(workingDirectory, file, ln);
                          if (session && (session.status === "paused" || session.status === "running")) {
                            void syncDebugBreakpoints(workingDirectory, session.session_id, file, updated).catch(() => {});
                          }
                        }}
                      >
                        <X size={11} aria-hidden="true" />
                      </button>
                    </div>
                    {editingCondKey === bpKey && workingDirectory && (
                      <input
                        type="text"
                        className="mc-dap-input text-[11px]"
                        placeholder={tr("条件表达式（如 i == 3）")}
                        value={condDraft}
                        onChange={(e) => setCondDraft(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === "Enter") {
                            setDebugBreakpointCondition(workingDirectory, file, ln, condDraft);
                            setEditingCondKey(null);
                            if (session && (session.status === "paused" || session.status === "running")) {
                              void syncDebugBreakpoints(
                                workingDirectory,
                                session.session_id,
                                file,
                                getFileDebugBreakpoints(workingDirectory, file),
                              ).catch(() => {});
                            }
                          } else if (e.key === "Escape") {
                            setEditingCondKey(null);
                          }
                        }}
                      />
                    )}
                  </div>
                );
              });
            })
          )}
          </div>
        </details>

        <details open className="mc-dap-section">
          <summary className="mc-dap-section-header"><span>{tr("调用栈")}</span></summary>
          <div className="mc-dap-section-body">
          {!session || session.stack_frames.length === 0 ? (
            <div className="mc-dap-muted">{tr("未暂停在栈帧")}</div>
          ) : (
            session.stack_frames.map((frame) => {
              const selected = (selectedFrameId ?? session.stack_frames[0]?.id) === frame.id;
              return (
                <button
                  key={frame.id}
                  type="button"
                  className="w-full text-left truncate border-0 py-0.5 px-1 rounded cursor-pointer font-mono block"
                  style={{
                    color: selected ? "var(--accent-primary)" : "var(--text-primary)",
                    background: selected ? "var(--accent-soft)" : "transparent",
                  }}
                  onClick={() => { void handleSelectFrame(frame.id, frame.path, frame.line); }}
                >
                  {frame.name} ({frame.path || "?"}:{frame.line})
                </button>
              );
            })
          )}
          </div>
        </details>

        <details open className="mc-dap-section">
          <summary className="mc-dap-section-header"><span>{tr("变量与求值")}</span></summary>
          <div className="mc-dap-section-body flex flex-col gap-1">
          <div className="flex items-center gap-1">
            <input
              type="text"
              className="mc-dap-input flex-1 min-w-0"
              placeholder={tr("表达式求值...")}
              value={evalInput}
              onChange={(e) => setEvalInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") void handleEvaluate();
              }}
            />
            <button
              type="button"
              className="mc-dap-eval-btn"
              disabled={!canStep || !evalInput.trim()}
              onClick={() => { void handleEvaluate(); }}
            >
              =
            </button>
          </div>
          {evalOutput && (
            <div className="font-mono text-[11px] truncate" style={{ color: "var(--accent-primary)" }} title={evalOutput}>
              {evalOutput}
            </div>
          )}
          <div className="flex-1 overflow-auto font-mono text-[11px]">
            {visibleVariables.map((v, idx) => (
              <VariableTreeRow
                key={`${v.name}:${idx}`}
                variable={v}
                depth={0}
                workingDirectory={workingDirectory}
                sessionId={session?.session_id}
                childrenByRef={childrenByRef}
                expandedRefs={expandedRefs}
                onToggleExpand={(ref) => { void handleToggleVariable(ref); }}
              />
            ))}
          </div>
          </div>
        </details>
      </div>

      {session?.output && (
        <pre className="mc-dap-output">
          {session.output.slice(-2000)}
        </pre>
      )}
    </div>
  );
}
