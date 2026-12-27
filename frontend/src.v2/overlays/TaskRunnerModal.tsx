import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useI18n } from "../i18n";
import { useAppStore } from "../stores";
import { useFocusTrap } from "../hooks/useFocusTrap";
import { appendOutputLog } from "../lib/output-channels";
import { pushToast } from "./ToastContainer";
import { isValidSpotlightReturnFocus, useSpotlightStore } from "./spotlight-store";
import {
  acknowledgeOverlayReturnFocus,
  clearOverlayReturnFocus,
  getOverlayReturnFocus,
} from "./CommandPaletteHandoff";
import {
  buildTaskExecutionCommand,
  discoverWorkspaceTasksDetailed,
  requestTerminalTask,
  type WorkspaceTaskDiscoveryError,
  type WorkspaceTaskItem,
} from "../lib/workspace-tasks";
import "./CommandPalette.css";
import "./UnifiedSearchDialog.css";

export function TaskRunnerModal({
  open,
  onClose,
}: {
  open: boolean;
  onClose: () => void;
}) {
  const { t: tr } = useI18n();
  const workingDirectory = useAppStore((s) => s.workingDirectory);
  const openTerminal = useAppStore((s) => s.openTerminal);
  const returnFocusRef = useRef<HTMLElement | null>(null);
  returnFocusRef.current = open && typeof document !== "undefined"
    ? isValidSpotlightReturnFocus(getOverlayReturnFocus("taskRunner"))
    : null;
  const dialogRef = useFocusTrap(open, returnFocusRef);
  const inputRef = useRef<HTMLInputElement>(null);
  const inertedWorkbenchChatRef = useRef<HTMLElement | null>(null);
  const discoveredRootRef = useRef<string>("");

  // Runs synchronously in commit before useFocusTrap's passive cleanup so a
  // stale #workbench-main-chat focus cannot be restored when TaskRunnerModal
  // closes while workbench owns input.
  useLayoutEffect(() => {
    if (!open) return;
    acknowledgeOverlayReturnFocus("taskRunner");
    if (dialogRef.current && !dialogRef.current.contains(document.activeElement)) {
      (inputRef.current ?? dialogRef.current).focus({ preventScroll: true });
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
      if (!state.taskRunnerOpen) clearOverlayReturnFocus("taskRunner");
      const chat = inertedWorkbenchChatRef.current;
      inertedWorkbenchChatRef.current = null;
      if (!chat || !chat.isConnected || chat.hidden) return;
      const overlayStillOpen = state.commandPaletteOpen || state.quickOpenVisible
        || state.shortcutsHelpOpen || state.liveArtifactsOpen || state.taskRunnerOpen
        || state.testExplorerOpen || state.pullRequestsOpen || useSpotlightStore.getState().open;
      if (!overlayStillOpen) chat.inert = false;
    };
  }, [open]);
  const [query, setQuery] = useState("");
  const [tasks, setTasks] = useState<WorkspaceTaskItem[]>([]);
  const [discoveryErrors, setDiscoveryErrors] = useState<WorkspaceTaskDiscoveryError[]>([]);
  const [loading, setLoading] = useState(false);
  const [activeIdx, setActiveIdx] = useState(0);

  useEffect(() => {
    if (!open) {
      discoveredRootRef.current = "";
      setTasks([]);
      setDiscoveryErrors([]);
      setLoading(false);
      return;
    }
    setQuery("");
    setActiveIdx(0);
    setTasks([]);
    setDiscoveryErrors([]);
    discoveredRootRef.current = "";
    inputRef.current?.focus();
    if (!workingDirectory) {
      setLoading(false);
      return;
    }
    let cancelled = false;
    const scanRoot = workingDirectory;
    setLoading(true);
    void discoverWorkspaceTasksDetailed(scanRoot)
      .then((result) => {
        if (cancelled) return;
        discoveredRootRef.current = scanRoot;
        setTasks(result.tasks);
        setDiscoveryErrors(result.errors);
      })
      .catch((error) => {
        if (cancelled) return;
        discoveredRootRef.current = scanRoot;
        setTasks([]);
        setDiscoveryErrors([{
          file: "tasks",
          message: error instanceof Error ? error.message : String(error ?? "Task discovery failed"),
        }]);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [open, workingDirectory]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return tasks;
    return tasks.filter(
      (task) =>
        task.label.toLowerCase().includes(q)
        || task.command.toLowerCase().includes(q)
        || (task.detail?.toLowerCase().includes(q) ?? false),
    );
  }, [tasks, query]);

  if (!open) return null;

  const clampedIdx = filtered.length ? Math.min(activeIdx, filtered.length - 1) : 0;

  const executeTask = (task: WorkspaceTaskItem | undefined) => {
    if (!task || loading) return;
    const current = useAppStore.getState();
    const ownerRoot = discoveredRootRef.current;
    if (!ownerRoot || ownerRoot !== current.workingDirectory) return;
    const ownerConversationId = current.conversationId || "";
    if (!ownerConversationId) {
      pushToast(tr("请先选择或创建会话后再运行任务"), "warning", 3000);
      return;
    }

    const compiled = buildTaskExecutionCommand(task, tasks, ownerRoot);
    if (compiled.error || !compiled.command) {
      const msg = compiled.error || tr("无法解析任务执行命令");
      appendOutputLog("Runtime", "error", `task (${task.label}): ${msg}`);
      pushToast(msg, "error", 3500);
      return;
    }
    for (const warning of compiled.warnings) {
      appendOutputLog("Runtime", "warn", `task (${task.label}): ${warning}`);
    }

    appendOutputLog("Runtime", "info", `task (${task.label}): ${compiled.command}`);
    openTerminal();
    requestTerminalTask({
      id: task.id,
      label: task.label,
      command: task.command || task.label,
      executionCommand: compiled.command,
      cwd: task.cwd || ownerRoot,
      env: task.env,
      presentationPanel: task.presentation?.panel,
      isBackground: task.isBackground,
      workspaceRoot: ownerRoot,
      conversationId: ownerConversationId,
      createdAt: Date.now(),
    });
    onClose();
  };

  return (
    <div className="overlay-backdrop unified-search-backdrop" onClick={onClose}>
      <div
        ref={dialogRef}
        className="modal-content command-palette-surface unified-search-dialog"
        role="dialog"
        aria-modal="true"
        aria-label={tr("工作区任务")}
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
        <input
          ref={inputRef}
          autoFocus
          className="command-palette-input"
          placeholder={tr("搜索工作区任务...")}
          value={query}
          onChange={(event) => {
            setQuery(event.target.value);
            setActiveIdx(0);
          }}
          onKeyDown={(event) => {
            if (event.key === "ArrowDown") {
              event.preventDefault();
              if (!loading) setActiveIdx((i) => (filtered.length ? (i + 1) % filtered.length : 0));
            } else if (event.key === "ArrowUp") {
              event.preventDefault();
              if (!loading) setActiveIdx((i) => (filtered.length ? (i - 1 + filtered.length) % filtered.length : 0));
            } else if (event.key === "Enter") {
              event.preventDefault();
              if (!loading) executeTask(filtered[clampedIdx]);
            }
          }}
        />
        {!loading && discoveryErrors.length > 0 && (
          <div
            role="alert"
            style={{
              padding: "6px 12px",
              fontSize: "var(--text-xxs)",
              color: "var(--status-error, #ef4444)",
              background: "var(--surface-soft)",
              borderBottom: "1px solid var(--border-subtle)",
            }}
          >
            {discoveryErrors.map((err) => `${err.file}: ${err.message}`).join(" · ")}
          </div>
        )}
        <div className="command-palette-listbox" role="listbox" aria-label={tr("工作区任务")}>
          {loading ? (
            <div className="command-palette-state">{tr("正在扫描任务...")}</div>
          ) : filtered.length === 0 ? (
            <div className="command-palette-state">
              {discoveryErrors.length > 0
                ? tr("任务配置读取失败")
                : tr("未检测到工作区任务")}
            </div>
          ) : (
            filtered.map((task, idx) => (
              <button
                key={task.id}
                type="button"
                className="command-palette-option"
                role="option"
                aria-selected={idx === clampedIdx}
                onMouseEnter={() => setActiveIdx(idx)}
                onClick={() => executeTask(task)}
              >
                <span style={{ flex: 1, minWidth: 0, display: "grid", gap: 3 }}>
                  <span>{task.label}</span>
                  {task.detail && <span className="command-palette-preview">{task.detail}</span>}
                </span>
                <kbd className="mc-kbd" style={{ color: "var(--text-muted)" }}>{task.source}</kbd>
              </button>
            ))
          )}
        </div>
      </div>
    </div>
  );
}
