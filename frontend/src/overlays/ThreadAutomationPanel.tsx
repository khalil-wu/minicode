import { useCallback, useEffect, useId, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { useI18n } from "../i18n";
import { useAppStore } from "../stores";
import type { ConversationMeta, ScheduledTaskEntry } from "../stores/types";
import { newConversationId } from "../stores/shared-helpers";
import { commandResultSucceeded, sendClientCommandAwaitResult } from "../protocol/ws-outbox";
import { SelectMenu } from "../components/SelectMenu";
import { ContextMenu } from "../components/ContextMenu";
import { Tip } from "../components/Tooltip";
import { isImeComposingEvent, useFocusTrap } from "../hooks/useFocusTrap";
import { useWorkbenchFocusGuard } from "../hooks/useWorkbenchFocusGuard";
import { ChevronDown, FolderOpen, Sliders } from "../lib/icons";
import { getDesktopPreferences, isDesktop, pickWorkspaceDirectory } from "../desktop/runtime";
import { selectableModelsForProvider } from "../lib/provider-models";
import { projectExecutionRoot, projectOwnsConversation, projectOwnsWorkspace } from "../lib/project-registry";
import { workspaceDisplayName } from "../lib/workspace-display";
import {
  loadThreadAutomations, openThreadAutomationSettings, removeThreadAutomationEditor, renameThreadAutomationEditor,
  saveThreadAutomationEditor, type ThreadAutomationEditor,
} from "../lib/automations-navigation";
import {
  buildAutomationSchedule, buildCustomSchedule, formatTimezoneDisplayLabel, parseAutomationRRule, readAutomationSchedule, readCustomSchedule,
  type AutomationScheduleDraft, type CustomScheduleDraft,
} from "../lib/automation-schedule";
import { AutomationFrequencySection, EndRepeatRow } from "./AutomationFrequencySection";
import { showConfirm, showPrompt } from "./DialogService";
const EMPTY_CONVERSATIONS: never[] = [];
import { pushToast } from "./ToastContainer";
import "./thread-automation-panel.css";

export interface AutomationTemplateSeed {
  name: string;
  prompt: string;
  schedule: string;
  pluginId?: string;
}

function extractEndRepeatDate(scheduleValue: string | undefined): string {
  if (!scheduleValue) return "";
  const match = /UNTIL=(\d{4})(\d{2})(\d{2})/i.exec(scheduleValue);
  return match ? `${match[1]}-${match[2]}-${match[3]}` : "";
}

function applyEndRepeatDate(baseSchedule: string | null, draft: AutomationScheduleDraft, endDate: string): string | null {
  if (!baseSchedule) return null;
  const trimmedDate = endDate.trim();
  const isRrule = /^RRULE:/i.test(baseSchedule.trim()) || /FREQ=/i.test(baseSchedule);
  if (!trimmedDate) {
    if (!isRrule) return baseSchedule;
    return baseSchedule.replace(/;UNTIL=[^;\r\n]+/gi, "");
  }
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(trimmedDate);
  if (!match) return baseSchedule;
  const untilToken = `UNTIL=${match[1]}${match[2]}${match[3]}T235959Z`;
  if (isRrule) {
    if (/UNTIL=/i.test(baseSchedule)) {
      return baseSchedule.replace(/UNTIL=[^;\r\n]+/i, untilToken);
    }
    return `${baseSchedule.trim()};${untilToken}`;
  }
  const timeMatch = /^(\d{2}):(\d{2})$/.exec(draft.time);
  const hour = timeMatch ? Number(timeMatch[1]) : 9;
  const minute = timeMatch ? Number(timeMatch[2]) : 0;
  if (draft.mode === "hourly") {
    const interval = Math.max(1, Math.trunc(Number(draft.intervalMinutes) || 60));
    return `RRULE:FREQ=MINUTELY;INTERVAL=${interval};${untilToken}`;
  }
  if (draft.mode === "weekdays") {
    return `RRULE:FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR;BYHOUR=${hour};BYMINUTE=${minute};${untilToken}`;
  }
  if (draft.mode === "weekly") {
    const days = draft.weekdays.length ? draft.weekdays.join(",") : "MO";
    return `RRULE:FREQ=WEEKLY;BYDAY=${days};BYHOUR=${hour};BYMINUTE=${minute};${untilToken}`;
  }
  return `RRULE:FREQ=DAILY;BYHOUR=${hour};BYMINUTE=${minute};${untilToken}`;
}

const localTimezone = Intl.DateTimeFormat().resolvedOptions().timeZone;
const isImeComposing = (event: KeyboardEvent<HTMLElement>): boolean => isImeComposingEvent(event);
const errorMessage = (error: unknown) => error instanceof Error ? error.message : String(error);
const taskKind = (task?: ScheduledTaskEntry) => task?.kind ?? (task && !task.conversation_id ? "cron" : "heartbeat");
const sourceIcon = (name: string) => <span className="automation-source-icon" aria-hidden="true" style={{ maskImage: `url(${import.meta.env.BASE_URL}apps/automation-${name}.svg)` }} />;
const DetailRow = ({ label, children }: { label: string; children: ReactNode }) => <div className="automation-detail-row"><span>{label}</span>{children}</div>;

// These glyphs use their own canvases, distinct from the general menu
// controls and from the approval info asset.
function AutomationPanelSourceGlyph({ icon }: { icon: "check" | "chevronDown" | "info" | "search" }) {
  switch (icon) {
    case "check":
      return <svg className="automation-panel-source-glyph" width={16} height={16} viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <path d="M11.5624 4.0338C11.7255 3.79403 12.0522 3.73111 12.2919 3.89415C12.5314 4.05717 12.5933 4.38398 12.4306 4.62364L7.539 11.818C7.30083 12.1681 6.80219 12.215 6.50286 11.9156L3.62786 9.03478C3.4231 8.82953 3.42363 8.4964 3.62884 8.29161C3.8341 8.08683 4.16722 8.08733 4.372 8.29259L6.92474 10.8512L11.5624 4.0338Z" fill="currentColor" />
      </svg>;
    case "chevronDown":
      return <svg className="automation-panel-source-glyph" width={12} height={12} viewBox="0 0 12 12" fill="none" aria-hidden="true">
        <path d="M8.71677 4.71677C8.87298 4.56056 9.12696 4.56056 9.28317 4.71677C9.43938 4.87298 9.43938 5.12696 9.28317 5.28317L6.45993 8.10642C6.20609 8.36023 5.79384 8.36023 5.54001 8.10642L2.71677 5.28317C2.56056 5.12696 2.56056 4.87298 2.71677 4.71677C2.87298 4.56056 3.12696 4.56056 3.28317 4.71677L5.99997 7.43356L8.71677 4.71677Z" fill="currentColor" />
      </svg>;
    case "info":
      return <svg className="automation-panel-source-glyph" width={18} height={18} viewBox="0 0 21 21" fill="none" aria-hidden="true">
        <path d="M10.6 9.70459C11.0142 9.70461 11.35 10.0404 11.35 10.4546V13.7876C11.35 14.2018 11.0142 14.5376 10.6 14.5376C10.1858 14.5376 9.84998 14.2018 9.84998 13.7876V10.4546C9.84998 10.0404 10.1858 9.70459 10.6 9.70459Z" fill="currentColor" />
        <path d="M10.6 6.2876C11.1292 6.28762 11.558 6.71732 11.558 7.24658C11.5578 7.77569 11.1291 8.20457 10.6 8.20459C10.0708 8.20459 9.64215 7.7757 9.64197 7.24658C9.64197 6.71731 10.0707 6.2876 10.6 6.2876Z" fill="currentColor" />
        <path fillRule="evenodd" clipRule="evenodd" d="M10.6 2.53955C14.9713 2.53955 18.515 6.08326 18.515 10.4546C18.515 14.8259 14.9713 18.3696 10.6 18.3696C6.22864 18.3696 2.68494 14.8259 2.68494 10.4546C2.68494 6.08326 6.22864 2.53955 10.6 2.53955ZM10.6 3.86963C6.96318 3.86963 4.01501 6.81779 4.01501 10.4546C4.01501 14.0914 6.96318 17.0396 10.6 17.0396C14.2368 17.0396 17.1849 14.0914 17.1849 10.4546C17.1849 6.81779 14.2368 3.86963 10.6 3.86963Z" fill="currentColor" />
      </svg>;
    case "search":
      return <svg className="automation-panel-source-glyph" width={14} height={14} viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <path fillRule="evenodd" clipRule="evenodd" d="M7.33057 1.98535C10.2484 1.98535 12.6136 4.3508 12.6138 7.26855C12.6138 8.58031 12.1346 9.77942 11.3433 10.7031L13.9897 13.3496C14.1655 13.5253 14.1655 13.8106 13.9897 13.9863C13.814 14.1621 13.5288 14.1621 13.353 13.9863L10.7017 11.335C9.78678 12.0942 8.61243 12.5518 7.33057 12.5518C4.41281 12.5516 2.04736 10.1864 2.04736 7.26855C2.04754 4.35091 4.41292 1.98553 7.33057 1.98535ZM7.33057 2.88574C4.90998 2.88592 2.94793 4.84796 2.94775 7.26855C2.94775 9.68929 4.90987 11.6522 7.33057 11.6523C9.75141 11.6523 11.7144 9.6894 11.7144 7.26855C11.7142 4.84786 9.75131 2.88574 7.33057 2.88574Z" fill="currentColor" />
      </svg>;
  }
}

export function ThreadAutomationPanel({ editor, onClose, onDiscard, initialTemplate, inSettings = false, variant = "panel", active = true, onTaskSaved, onTaskRemoved, onDraftState }: {
  editor: ThreadAutomationEditor;
  onClose?: () => void;
  onDiscard?: () => void;
  initialTemplate?: AutomationTemplateSeed | null;
  inSettings?: boolean;
  variant?: "panel" | "create-dialog";
  active?: boolean;
  onTaskSaved?: (task: ScheduledTaskEntry, draftUnchanged: boolean) => void;
  onTaskRemoved?: (task: ScheduledTaskEntry) => void;
  onDraftState?: (dirty: boolean, saving: boolean) => void;
}) {
  const { t: tr, locale, formatMessage, formatRichMessage } = useI18n();
  const pick = (zh: string, en: string) => (locale === "en-US" ? en : zh);
  const createDialog = variant === "create-dialog";
  const projects = useAppStore(state => state.recentWorkspaces);
  const conversations = useAppStore(state => active ? state.conversations : EMPTY_CONVERSATIONS);
  const selectedConversationId = useAppStore(state => state.conversationId);
  const currentProvider = useAppStore(state => state.currentProvider);
  const currentModel = useAppStore(state => state.currentModel);
  const availableModels = useAppStore(state => state.availableModels);
  const availableModelLabels = useAppStore(state => state.availableModelLabels);
  const availableModelOptions = useAppStore(state => state.availableModelOptions);
  const modelsSource = useAppStore(state => state.modelsSource);
  const [catalog, setCatalog] = useState(() => {
    const state = useAppStore.getState();
    if (state.conversationId !== editor.owner.id && editor.owner.schedulerScope !== "global") return { provider: editor.task?.provider ?? "", currentModel: "", labels: {} as Record<string, string>, models: [] as string[], options: [] as typeof state.availableModelOptions };
    return { provider: state.currentProvider as string, currentModel: state.currentModel, labels: state.availableModelLabels,
      models: selectableModelsForProvider(state.availableModels, state.currentModel, state.currentProvider, state.modelsSource), options: state.availableModelOptions };
  });
  useEffect(() => {
    if (selectedConversationId !== editor.owner.id && editor.owner.schedulerScope !== "global") return;
    setCatalog({ provider: currentProvider, currentModel, labels: availableModelLabels,
      models: selectableModelsForProvider(availableModels, currentModel, currentProvider, modelsSource), options: availableModelOptions });
  }, [editor.owner.id, editor.owner.schedulerScope, selectedConversationId, currentProvider, currentModel, availableModels, availableModelLabels, availableModelOptions, modelsSource]);
  const [savedTask, setSavedTask] = useState(editor.task);
  const [name, setName] = useState(editor.task?.name ?? initialTemplate?.name ?? editor.owner.title);
  const [prompt, setPrompt] = useState(editor.task?.prompt ?? initialTemplate?.prompt ?? "");
  const [kind, setKind] = useState<"heartbeat" | "cron">(() => (
    editor.task ? taskKind(editor.task) : (createDialog && !editor.owner.id ? "cron" : taskKind(editor.task))
  ));
  const [isolation, setIsolation] = useState<"workspace" | "worktree">(
    editor.task?.isolation === "worktree" ? "worktree" : "workspace",
  );
  const [targetId, setTargetId] = useState(editor.task?.conversation_id || (createDialog ? "" : editor.owner.id));
  const createdTargetId = useRef("");
  const [executionRoot, setExecutionRoot] = useState<string | null>(
    editor.task?.execution_workspace_root ?? (createDialog && !editor.task && editor.owner.workspaceRoot === "" ? "" : null),
  );
  const [provider, setProvider] = useState<string | null>(editor.task?.provider ?? null);
  const [model, setModel] = useState<string | null>(editor.task?.model ?? null);
  const [effort, setEffort] = useState<string | null>(editor.task?.reasoning_effort ?? null);
  const [notificationPolicy, setNotificationPolicy] = useState(editor.task?.notification_policy ?? null);
  const [autoArchive, setAutoArchive] = useState<boolean>(() => editor.task?.auto_archive === true);
  const [timezone, setTimezone] = useState<string>(() => editor.task?.timezone || localTimezone);
  const [endRepeatDate, setEndRepeatDate] = useState<string>(() => extractEndRepeatDate(editor.task?.schedule ?? initialTemplate?.schedule));
  const [endRepeatDirty, setEndRepeatDirty] = useState(false);
  const [schedule, setSchedule] = useState(() => readAutomationSchedule(editor.task?.schedule ?? initialTemplate?.schedule ?? (createDialog ? "0 9 * * *" : undefined)));
  const [custom, setCustom] = useState(() => readCustomSchedule(schedule.customRrule));
  const [customDirty, setCustomDirty] = useState(false);
  const [scheduleDirty, setScheduleDirty] = useState(false);
  const [originalSchedule, setOriginalSchedule] = useState(editor.task?.schedule ?? initialTemplate?.schedule ?? buildAutomationSchedule(schedule)!);
  const [pending, setPending] = useState<"save" | "run" | "toggle" | "delete" | null>(null);
  const pendingRef = useRef(false);
  const deleted = useRef(false);
  const [failedPatch, setFailedPatch] = useState<string | null>(null);
  const [saveError, setSaveError] = useState("");
  const [actionMenu, setActionMenu] = useState<HTMLElement | null>(null);
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const advancedId = useId();
  const baseSchedule = scheduleDirty ? schedule.mode === "custom" && custom && customDirty ? buildCustomSchedule(custom) : buildAutomationSchedule(schedule) : originalSchedule;
  const effectiveSchedule = endRepeatDirty || Boolean(endRepeatDate) ? applyEndRepeatDate(baseSchedule, schedule, endRepeatDate) : baseSchedule;
  const modelOptions = model && (!provider || provider === catalog.provider)
    ? catalog.options.find(option => option.model === model) : undefined;
  const effortOptions = modelOptions?.reasoningEffortLevels ?? [];
  const effectiveEffort = !model
    ? null
    : modelOptions
      ? (effort && effortOptions.includes(effort) ? effort : null)
      : effort;
  const resolvedExecutionRoot = executionRoot !== null
    ? executionRoot
    : (!savedTask?.workspace_root && editor.owner.workspaceRoot === "" ? "" : null);
  const rawFields = useMemo(() => ({
    name: createDialog && !savedTask ? prompt.trim().split("\n")[0] : name.trim(), prompt: prompt.trim(), schedule: effectiveSchedule ?? "", kind,
    timezone, isolation: kind === "cron" ? isolation : (savedTask?.isolation ?? "workspace"),
    permission_mode: savedTask?.permission_mode ?? "auto", notification_policy: notificationPolicy, auto_archive: autoArchive,
    conversation_id: kind === "heartbeat" ? targetId : "",
    execution_workspace_root: kind === "cron" ? resolvedExecutionRoot : null,
    provider: kind === "cron" ? provider : null, model: kind === "cron" ? model : null,
    reasoning_effort: kind === "cron" ? effort : null,
  }), [name, prompt, effectiveSchedule, kind, isolation, createDialog, savedTask, notificationPolicy, autoArchive, timezone, targetId, resolvedExecutionRoot, provider, model, effort]);
  const fields = useMemo(() => ({
    ...rawFields,
    reasoning_effort: kind === "cron" ? effectiveEffort : null,
  }), [rawFields, kind, effectiveEffort]);
  const rawPatch = JSON.stringify(rawFields);
  const patchRef = useRef(rawPatch);
  patchRef.current = rawPatch;
  const [savedRawPatch, setSavedRawPatch] = useState(rawPatch);
  const canSave = Boolean(fields.name && fields.prompt && effectiveSchedule && (kind === "cron" || targetId || !savedTask));
  const ownerScope = editor.owner.schedulerScope === "global" ? { scheduler_scope: "global" as const }
    : { owner_conversation_id: editor.owner.id, workspace_root: editor.owner.workspaceRoot };
  const currentTarget = conversations.find(conversation => conversation.id === targetId);
  const targetLabel = currentTarget?.title ?? (targetId === editor.owner.id ? editor.owner.title : tr("聊天不可用"));
  const root = executionRoot ?? savedTask?.workspace_root ?? editor.owner.workspaceRoot;
  const selectedProject = projects.find(project => projectOwnsWorkspace(project, root));
  const projectValue = root === "" ? "__none__" : selectedProject?.path ?? "__owner__";
  const selectableModels = provider && provider !== catalog.provider ? [] : catalog.models;
  const savedTaskRef = useRef(savedTask);
  const externalTaskRef = useRef(editor.task);
  savedTaskRef.current = savedTask;

  // Settings and the kept-mounted sidebar share the acknowledged task. Adopt an
  // external edit only when this pane has no unsaved patch of its own.
  useEffect(() => {
    const task = editor.task;
    if (task === externalTaskRef.current) return;
    externalTaskRef.current = task;
    if (!task || task === savedTask || pending || rawPatch !== savedRawPatch) return;
    const nextKind = taskKind(task);
    if (task.name !== savedTask?.name) setName(task.name);
    if (task.prompt !== savedTask?.prompt) setPrompt(task.prompt);
    setKind(nextKind); setTargetId(task.conversation_id || editor.owner.id);
    setIsolation(task.isolation === "worktree" ? "worktree" : "workspace");
    setExecutionRoot(task.execution_workspace_root ?? null); setProvider(task.provider ?? null);
    setModel(task.model ?? null); setEffort(task.reasoning_effort ?? null); setNotificationPolicy(task.notification_policy ?? null);
    setAutoArchive(task.auto_archive === true); setTimezone(task.timezone || localTimezone);
    const nextSchedule = readAutomationSchedule(task.schedule);
    setSchedule(nextSchedule); setCustom(readCustomSchedule(nextSchedule.customRrule));
    setOriginalSchedule(task.schedule); setScheduleDirty(false); setCustomDirty(false);
    setSavedTask(task);
    setSavedRawPatch(JSON.stringify({ name: task.name.trim(), prompt: task.prompt.trim(), schedule: task.schedule, kind: nextKind,
      timezone: task.timezone || localTimezone, isolation: task.isolation ?? "workspace", permission_mode: task.permission_mode,
      notification_policy: task.notification_policy ?? null, auto_archive: task.auto_archive === true,
      conversation_id: nextKind === "heartbeat" ? task.conversation_id || editor.owner.id : "",
      execution_workspace_root: nextKind === "cron" ? task.execution_workspace_root ?? null : null,
      provider: nextKind === "cron" ? task.provider ?? null : null, model: nextKind === "cron" ? task.model ?? null : null,
      reasoning_effort: nextKind === "cron" ? task.reasoning_effort ?? null : null }));
  }, [editor.task, editor.owner.id, savedTask, pending, rawPatch, savedRawPatch]);

  const save = useCallback(async (options?: { runAfterSave?: boolean }) => {
    if (!canSave || pendingRef.current || deleted.current) return null;
    pendingRef.current = true;
    setPending("save"); setSaveError(""); setFailedPatch(null);
    const requestedPatch = rawPatch;
    try {
      const task = savedTaskRef.current;
      let targetConversationId = fields.conversation_id;
      if (!task && fields.kind === "heartbeat" && !fields.conversation_id) {
        if (!createdTargetId.current) {
          const conversationId = newConversationId();
          const created = await sendClientCommandAwaitResult({ type: "conversation.create", conversation_id: conversationId,
            title: fields.name, workspace_root: editor.owner.workspaceRoot, permission_mode: "auto", activate: false }, "conversation.create");
          if (!commandResultSucceeded(created)) throw new Error(created.message || tr("无法创建定时任务聊天。"));
          createdTargetId.current = created.data!.conversation_id as string;
        }
        targetConversationId = createdTargetId.current;
      }
      const isProjectless = fields.kind === "cron" && fields.execution_workspace_root === "";
      const projectlessBase = isProjectless ? (await getDesktopPreferences()).defaultTaskDirectory : null;
      const effectiveOwnerScope = isProjectless && !editor.owner.workspaceRoot
        ? { scheduler_scope: "global" as const }
        : ownerScope;
      const globalWorkspaceRoot = !task && effectiveOwnerScope.scheduler_scope === "global"
        ? { task_workspace_root: fields.execution_workspace_root ?? editor.owner.workspaceRoot }
        : {};
      const configuration = { ...fields, conversation_id: targetConversationId, projectless_base: projectlessBase, ...globalWorkspaceRoot, ...effectiveOwnerScope };
      const result = await sendClientCommandAwaitResult(task
        ? { type: "scheduler.update", task_id: task.id, task_workspace_root: task.workspace_root, ...configuration }
        : { type: "scheduler.add", ...configuration }, task ? "scheduler.update" : "scheduler.add");
      if (!commandResultSucceeded(result)) throw new Error(result.message || tr("无法保存定时任务"));
      const saved = (result.data as unknown as { task: ScheduledTaskEntry }).task;
      if (!task && createDialog) setName(saved.name);
      if (!task && fields.kind === "heartbeat" && !fields.conversation_id) setTargetId(targetConversationId);
      const savedKind = saved.kind ?? kind;
      const persistedEffort = savedKind === "cron" ? (saved.reasoning_effort ?? null) : null;
      if (patchRef.current === requestedPatch) {
        setEffort(persistedEffort);
      }
      setSavedTask(saved);
      setSavedRawPatch(JSON.stringify({
        ...JSON.parse(requestedPatch),
        conversation_id: targetConversationId,
        reasoning_effort: persistedEffort,
      }));
      saveThreadAutomationEditor(editor.id, saved);
      if (options?.runAfterSave) {
        const runResult = await sendClientCommandAwaitResult({
          type: "scheduler.run_now",
          task_id: saved.id,
          task_workspace_root: saved.workspace_root,
          ...effectiveOwnerScope,
        }, "scheduler.run_now");
        if (!commandResultSucceeded(runResult)) {
          pushToast(runResult.message || tr("定时任务操作未完成。"), "warning");
        } else {
          pushToast(pick("已保存并触发定时任务立即运行。", "Saved and started scheduled task."), "success");
        }
      }
      onTaskSaved?.(saved, patchRef.current === requestedPatch);
      return saved;
    } catch (error) {
      const message = errorMessage(error);
      setFailedPatch(requestedPatch); setSaveError(message);
      pushToast(`${tr("无法保存定时任务")}：${message}`, "error");
      return null;
    } finally { pendingRef.current = false; setPending(null); }
  }, [canSave, rawPatch, fields, kind, ownerScope, editor.id, editor.owner.id, editor.owner.workspaceRoot, editor.owner.schedulerScope, createDialog, onTaskSaved, tr, pick]);

  useEffect(() => {
    // Desktop 49173 JnRp submits the modal explicitly. The in-thread
    // panel retains its separate autosave behaviour.
    if (createDialog || !active || !savedTask || !canSave || pending || deleteOpen || deleted.current || rawPatch === savedRawPatch || rawPatch === failedPatch) return;
    const timeout = window.setTimeout(() => { void save(); }, 600);
    return () => window.clearTimeout(timeout);
  }, [active, createDialog, savedTask, canSave, pending, deleteOpen, rawPatch, savedRawPatch, failedPatch, save]);

  const changeSchedule = (next: AutomationScheduleDraft) => {
    if (next.mode === "weekly" && schedule.mode !== "weekly") next = { ...next, weekdays: [next.weekdays[0]] };
    if (next.mode === "custom" && schedule.mode !== "custom") {
      const value = effectiveSchedule && parseAutomationRRule(effectiveSchedule) ? effectiveSchedule : buildAutomationSchedule(schedule) ?? "";
      next = { ...next, customRrule: value };
      setCustom(readCustomSchedule(value));
      setCustomDirty(false);
    }
    setSchedule(next); setScheduleDirty(true);
  };
  const changeCustom = (next: CustomScheduleDraft) => { setCustom(next); setCustomDirty(true); setScheduleDirty(true); };
  const saveRule = (value: string) => { setSchedule(current => ({ ...current, customRrule: value })); setCustom(readCustomSchedule(value)); setCustomDirty(false); setScheduleDirty(true); };
  const runNow = async () => {
    if (!savedTask || pendingRef.current) return;
    pendingRef.current = true; setPending("run");
    try {
      const result = await sendClientCommandAwaitResult({
        type: "scheduler.run_now",
        task_id: savedTask.id,
        task_workspace_root: savedTask.workspace_root,
        ...ownerScope,
      }, "scheduler.run_now");
      if (!commandResultSucceeded(result)) throw new Error(result.message || tr("定时任务操作未完成。"));
      pushToast(pick("已触发定时任务立即运行。", "Scheduled task run started."), "success");
    } catch (error) { pushToast(errorMessage(error), "error"); }
    finally { pendingRef.current = false; setPending(null); }
  };
  const toggle = async () => {
    if (!savedTask || pendingRef.current) return;
    pendingRef.current = true; setPending("toggle");
    try {
      const result = await sendClientCommandAwaitResult({ type: "scheduler.toggle", task_id: savedTask.id, task_workspace_root: savedTask.workspace_root, enabled: !savedTask.enabled, ...ownerScope }, "scheduler.toggle");
      if (!commandResultSucceeded(result)) throw new Error(result.message || tr("无法更新定时任务状态"));
      const task = (result.data as unknown as { task: ScheduledTaskEntry }).task;
      setSavedTask(task); saveThreadAutomationEditor(editor.id, task);
      onTaskSaved?.(task, rawPatch === savedRawPatch);
    } catch (error) { pushToast(errorMessage(error), "error"); }
    finally { pendingRef.current = false; setPending(null); }
  };
  const remove = async () => {
    if (!savedTask || pendingRef.current) return;
    pendingRef.current = true; setPending("delete");
    try {
      const result = await sendClientCommandAwaitResult({ type: "scheduler.remove", task_id: savedTask.id, task_workspace_root: savedTask.workspace_root, ...ownerScope }, "scheduler.remove");
      if (!commandResultSucceeded(result)) throw new Error(result.message || tr("无法删除定时任务"));
      deleted.current = true;
      onTaskRemoved?.(savedTask);
      onClose?.(); removeThreadAutomationEditor(editor.id);
    } catch (error) { pushToast(errorMessage(error), "error"); }
    finally { pendingRef.current = false; setPending(null); }
  };

  const isDirty = savedTask
    ? rawPatch !== savedRawPatch
    : Boolean(prompt.trim() || scheduleDirty || endRepeatDirty || (name.trim() && name.trim() !== (editor.owner.title || "").trim()));
  useEffect(() => { onDraftState?.(isDirty, pending === "save"); }, [isDirty, pending, onDraftState]);

  const discardChanges = async () => {
    if (!isDirty || pendingRef.current) return;
    const confirmed = await showConfirm({
      title: pick("放弃未保存的更改？", "Discard unsaved changes?"),
      message: pick("关闭或放弃后，尚未保存的定时任务更改将会丢失。", "Your unsaved automation edits will be lost."),
      confirmLabel: pick("放弃更改", "Discard changes"),
      danger: true,
    });
    if (!confirmed) return;
    if (savedTask) {
      const nextKind = taskKind(savedTask);
      setName(savedTask.name);
      setPrompt(savedTask.prompt);
      setKind(nextKind);
      setTargetId(savedTask.conversation_id || editor.owner.id);
      setIsolation(savedTask.isolation === "worktree" ? "worktree" : "workspace");
      setExecutionRoot(savedTask.execution_workspace_root ?? null);
      setProvider(savedTask.provider ?? null);
      setModel(savedTask.model ?? null);
      setEffort(savedTask.reasoning_effort ?? null);
      setNotificationPolicy(savedTask.notification_policy ?? null);
      setAutoArchive(savedTask.auto_archive === true);
      setTimezone(savedTask.timezone || localTimezone);
      const nextSchedule = readAutomationSchedule(savedTask.schedule);
      setSchedule(nextSchedule);
      setCustom(readCustomSchedule(nextSchedule.customRrule));
      setEndRepeatDate(extractEndRepeatDate(savedTask.schedule));
      setEndRepeatDirty(false);
      setOriginalSchedule(savedTask.schedule);
      setScheduleDirty(false);
      setCustomDirty(false);
      setFailedPatch(null);
      setSaveError("");
    } else {
      setName(editor.owner.title);
      setPrompt("");
      setScheduleDirty(false);
      setCustomDirty(false);
      setEndRepeatDate("");
      setEndRepeatDirty(false);
      setFailedPatch(null);
      setSaveError("");
      onDiscard?.();
      if (!onDiscard) onClose?.();
    }
  };

  const browseProjectFolder = async () => {
    const picked = isDesktop()
      ? await pickWorkspaceDirectory()
      : await showPrompt({
          title: pick("选择执行目录", "Choose workspace folder"),
          message: pick("输入此定时任务运行时的项目文件夹路径。", "Enter the workspace folder path for this automation."),
          placeholder: pick("例如 /Users/dev/project", "e.g. /Users/dev/project"),
          confirmLabel: tr("确定"),
        });
    const trimmed = picked?.trim();
    if (!trimmed) return;
    setExecutionRoot(trimmed);
  };

  const projectModelRows = <>
    <DetailRow label={tr("项目")}><div style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
      <SelectMenu className="automation-select" value={projectValue} selectedLabel={root === "" ? tr("automations.projectNone") : undefined} ariaLabel={tr("定时任务项目")} align="end"
        onValueChange={value => {
          const nextRoot = value === "__none__" ? "" : value === "__owner__" ? null : projectExecutionRoot(projects.find(project => project.path === value)!);
          setExecutionRoot(nextRoot);
          if (nextRoot === "") setIsolation("workspace");
        }}>
        <option value="__none__">{tr("不在项目中工作")}</option>
        {!selectedProject && root !== "" && <option value="__owner__">{workspaceDisplayName(root)}</option>}
        {projects.map(project => <option key={project.path} value={project.path}>{project.name || workspaceDisplayName(project.path)}</option>)}
      </SelectMenu>
      <button
        type="button"
        className="mc-icon-button"
        data-testid="automation-browse-project-folder"
        aria-label={pick("选择项目文件夹", "Browse workspace folder")}
        title={pick("选择项目文件夹", "Browse workspace folder")}
        disabled={Boolean(pending)}
        onClick={() => void browseProjectFolder()}
      >
        <FolderOpen size={14} aria-hidden="true" />
      </button>
    </div></DetailRow>
    <DetailRow label={pick("隔离环境", "Isolation")}><SelectMenu className="automation-select" value={root === "" ? "workspace" : isolation} disabled={root === ""} ariaLabel={pick("定时任务隔离环境", "Scheduled task isolation")} align="end"
      onValueChange={value => setIsolation(value === "worktree" ? "worktree" : "workspace")}>
      <option value="workspace">{pick("工作区", "Workspace")}</option>
      <option value="worktree">{pick("独立工作树", "Worktree")}</option>
    </SelectMenu></DetailRow>
    <DetailRow label={tr("模型")}><SelectMenu className="automation-select" value={model ?? ""} selectedLabel={model ? undefined : tr("选择模型")} ariaLabel={tr("定时任务模型")} align="end" onValueChange={value => {
      setModel(value || null); setProvider(value ? catalog.provider : null);
      setEffort(value ? catalog.options.find(option => option.model === value)?.defaultReasoningEffort ?? null : null);
    }}>
      {model && !selectableModels.includes(model) && <option value={model} disabled>{model}</option>}
      {selectableModels.map(value => <option key={value} value={value}>{catalog.labels[value] || value}</option>)}
    </SelectMenu></DetailRow>
    <DetailRow label={tr("思考强度")}><SelectMenu className="automation-select" value={effectiveEffort ?? ""} disabled={!model || !effortOptions.length} ariaLabel={tr("定时任务思考强度")} align="end" onValueChange={value => setEffort(value || null)}>
      <option value="">{tr("默认")}</option>
      {effectiveEffort && !effortOptions.includes(effectiveEffort) && <option value={effectiveEffort} disabled>{formatMessage({ id: "settings.automations.reasoning.unsupported" }, { effort: effectiveEffort })}</option>}
      {effortOptions.map(value => <option key={value} value={value}>{value}</option>)}
    </SelectMenu></DetailRow>
  </>;
  const notificationRow = <>
    <DetailRow label={tr("通知")}><SelectMenu className="automation-select" value={notificationPolicy ?? ""} onValueChange={value => setNotificationPolicy(value === "failed_runs_only" ? value : null)} ariaLabel={tr("通知")} align="end">
      <option value="">{kind === "heartbeat" ? tr("重要更新") : tr("所有运行")}</option><option value="failed_runs_only">{tr("仅失败运行")}</option>
    </SelectMenu></DetailRow>
    {kind === "cron" && <DetailRow label={formatMessage({ id: "automations.configuration.autoArchive", defaultMessage: "Archive successful runs" })}>
      <button
        type="button"
        className="automation-new-chat-toggle"
        role="switch"
        data-testid="automation-auto-archive-toggle"
        aria-label={formatMessage({ id: "automations.configuration.autoArchive", defaultMessage: "Archive successful runs" })}
        aria-checked={autoArchive}
        onClick={() => setAutoArchive(current => !current)}
      >
        <span />
      </button>
    </DetailRow>}
  </>;

  if (createDialog) {
    const timezoneLabel = formatTimezoneDisplayLabel(locale, timezone);
    const isCreatingNew = !savedTask;
    return <form className="automation-create-form" data-creation={isCreatingNew ? "" : undefined} onSubmit={event => {
      event.preventDefault();
      if (isCreatingNew || isDirty) void save();
    }}>
      {!isCreatingNew && <input className="automation-edit-name" name="title" type="text" required maxLength={250}
        aria-label={formatMessage({ id: "automations.configuration.name", defaultMessage: "Name" })}
        placeholder={tr("任务名称")} value={name} onChange={event => setName(event.target.value)} />}
      <textarea className="automation-create-description" aria-label={tr("说明…")} placeholder={tr("说明…")} value={prompt} rows={3} onChange={event => setPrompt(event.target.value)} />
      <AutomationFrequencySection
        variant="dialog"
        timezoneLabel={timezoneLabel}
        timezone={timezone}
        onTimezoneChange={setTimezone}
        draft={schedule}
        custom={custom}
        endRepeatDate={endRepeatDate}
        onEndRepeatDateChange={isCreatingNew ? undefined : (date) => { setEndRepeatDate(date); setEndRepeatDirty(true); }}
        onChange={changeSchedule}
        onCustomChange={changeCustom}
        onRuleSave={saveRule}
      />
      <button type="button" className="automation-advanced-trigger" aria-expanded={advancedOpen} aria-controls={advancedId} onClick={() => setAdvancedOpen(open => !open)}>{tr("高级")}<ChevronDown size={14} /></button>
      <section id={advancedId} className="automation-create-advanced" aria-label={tr("高级")} hidden={!advancedOpen}>
        {isCreatingNew && (
          <EndRepeatRow
            endRepeatDate={endRepeatDate}
            onEndRepeatDateChange={(date) => { setEndRepeatDate(date); setEndRepeatDirty(true); }}
          />
        )}
        {notificationRow}
        <DetailRow label={tr("每次运行时都开启新聊天")}><button type="button" className="automation-new-chat-toggle" role="switch" aria-label={tr("每次运行时都开启新聊天")} aria-checked={kind === "cron"} onClick={() => setKind(kind === "cron" ? "heartbeat" : "cron")}><span /></button></DetailRow>
        {kind === "cron" && projectModelRows}
      </section>
      <div className="automation-dialog-actions">
        {!isCreatingNew && isDirty && !pending && (
          <button
            type="button"
            className="automation-ghost-button"
            data-testid="automation-discard-changes-btn"
            onClick={() => void discardChanges()}
          >
            {pick("放弃更改", "Discard changes")}
          </button>
        )}
        <button type="button" className="automation-ghost-button" onClick={onClose}>{tr("取消")}</button>
        {!isCreatingNew && (
          <button
            type="button"
            className="automation-ghost-button"
            data-testid="automation-save-and-run-btn"
            disabled={!canSave || Boolean(pending)}
            onClick={() => void save({ runAfterSave: true })}
          >
            {pick("保存并立即运行", "Save & run now")}
          </button>
        )}
        <button type="submit" className="automation-primary-button" disabled={!canSave || Boolean(pending) || (!isCreatingNew && !isDirty)}>{pending === "save" ? tr("正在保存…") : savedTask ? tr("保存") : tr("创建")}</button>
      </div>
    </form>;
  }

  return <div className={`thread-automation-panel${inSettings ? " thread-automation-in-settings" : ""}`}>
    <div className="thread-automation-scroll"><div className="thread-automation-content">
      <div className="automation-heading"><input className="automation-title" value={name} aria-label={tr("任务名称")} placeholder={tr("任务名称")}
        onChange={event => { setName(event.target.value); renameThreadAutomationEditor(editor.id, event.target.value); }} />
        {savedTask && <button type="button" className="mc-icon-button" aria-label={tr("定时任务操作")} title={tr("定时任务操作")} aria-haspopup="menu" aria-expanded={Boolean(actionMenu)}
          disabled={Boolean(pending)} onClick={event => setActionMenu(event.currentTarget)}><Sliders aria-hidden="true" /></button>}
      </div>
      <textarea className="automation-prompt" aria-label={tr("提示词")} placeholder={tr("要运行的提示词")} value={prompt} rows={3} onChange={event => setPrompt(event.target.value)} />
      <section className="automation-section"><div className="automation-section-heading"><h3>{tr("详情")}</h3>
        {kind === "cron" && <Tip content={formatRichMessage({
          id: fields.permission_mode === "bypass"
            ? "settings.automations.banner.dangerChatGPT"
            : fields.permission_mode === "read_only"
              ? "settings.automations.banner.defaultHowTo.readOnly"
              : "settings.automations.banner.defaultHowTo.configuredSandbox",
        }, {
          rulesDocsLink: chunks => <span>{chunks}</span>,
        })}>
          <button type="button" className="mc-icon-button automation-permission-info" aria-label={tr("定时任务权限详情")}><AutomationPanelSourceGlyph icon="info" /></button>
        </Tip>}
      </div>
        {kind === "cron" && (
          <div
            data-testid="automation-sandbox-banner"
            data-tone={fields.permission_mode === "bypass" ? "danger" : "info"}
            role="status"
            aria-label={formatMessage({ id: "settings.automations.banner.tooltipLabel" })}
            style={{
              padding: "8px 10px",
              borderRadius: 8,
              fontSize: 12,
              lineHeight: 1.45,
              border: "1px solid var(--border-subtle)",
              background: fields.permission_mode === "bypass"
                ? "var(--color-background-danger-soft-alpha)"
                : "var(--surface-soft)",
              color: fields.permission_mode === "bypass"
                ? "var(--color-text-danger-soft-alpha)"
                : "var(--text-secondary)",
            }}
          >
            {formatRichMessage({
              id: fields.permission_mode === "bypass"
                ? "settings.automations.banner.dangerChatGPT"
                : fields.permission_mode === "read_only"
                  ? "settings.automations.banner.defaultHowTo.readOnly"
                  : "settings.automations.banner.defaultHowTo.configuredSandbox",
            }, {
              rulesDocsLink: chunks => <strong>{chunks}</strong>,
            })}
          </div>
        )}
        <DetailRow label={tr("运行于")}><AutomationTargetPicker editor={editor} taskId={savedTask?.id} value={kind === "cron" ? "" : targetId} allowNewDedicated={!savedTask} label={kind === "cron" ? tr("每次新建聊天") : !targetId ? formatMessage({ id: "settings.automations.destination.newDedicatedChat" }) : targetLabel}
          onChange={(id, title) => {
            if (id === "__dedicated__") { setKind("heartbeat"); setTargetId(""); return; }
            setKind(id ? "heartbeat" : "cron");
            if (id) setTargetId(id);
            if (!name.trim() && title) { setName(title); renameThreadAutomationEditor(editor.id, title); }
          }} /></DetailRow>
        {kind === "cron" && projectModelRows}
      </section>
      <AutomationFrequencySection
        draft={schedule}
        custom={custom}
        timezone={timezone}
        onTimezoneChange={setTimezone}
        endRepeatDate={endRepeatDate}
        onEndRepeatDateChange={(date) => { setEndRepeatDate(date); setEndRepeatDirty(true); }}
        onChange={changeSchedule}
        onCustomChange={changeCustom}
        onRuleSave={saveRule}
        afterScheduleRows={notificationRow}
      />
    </div></div>
    {(!inSettings || (canSave && failedPatch === rawPatch) || isDirty) && <div className="thread-automation-footer">
      {savedTask ? <>
        {isDirty && !pending && <button type="button" className="automation-ghost-button" data-testid="automation-discard-changes-btn" onClick={() => void discardChanges()}>{pick("放弃更改", "Discard changes")}</button>}
        {canSave && failedPatch === rawPatch && <button type="button" title={saveError} disabled={Boolean(pending)} onClick={() => void save()}>{tr("重试保存")}</button>}
        {canSave && isDirty && <button type="button" data-testid="automation-save-and-run-btn" disabled={Boolean(pending)} onClick={() => void save({ runAfterSave: true })}>{pick("保存并立即运行", "Save & run now")}</button>}
        {!inSettings && <button type="button" onClick={() => openThreadAutomationSettings(editor.owner, savedTask)}>{tr("打开设置")}<span className="automation-source-icon" aria-hidden="true" style={{ maskImage: `url(${import.meta.env.BASE_URL}apps/open-in.svg)` }} /></button>}
      </> : <>
        <button type="button" className="automation-ghost-button" disabled={Boolean(pending)} onClick={() => { if (isDirty) void discardChanges(); else onClose?.(); }}>{tr("取消")}</button>
        <button type="button" className="automation-ghost-button" data-testid="automation-save-and-run-btn" disabled={!canSave || Boolean(pending)} onClick={() => void save({ runAfterSave: true })}>{pick("保存并立即运行", "Save & run now")}</button>
        <button type="button" disabled={!canSave || Boolean(pending)} onClick={() => void save()}>{pending === "save" ? tr("正在保存…") : tr("创建定时任务")}</button>
      </>}
    </div>}
    {actionMenu && savedTask && <ContextMenu anchor={actionMenu} position={{ x: actionMenu.getBoundingClientRect().right, y: actionMenu.getBoundingClientRect().bottom }} onClose={() => setActionMenu(null)} ariaLabel={tr("定时任务操作")} items={[
      { label: tr("立即运行"), icon: sourceIcon("resume"), onClick: () => { void runNow(); } },
      { label: savedTask.enabled ? tr("暂停") : tr("恢复"), icon: sourceIcon(savedTask.enabled ? "pause" : "resume"), onClick: () => { void toggle(); } },
      { label: tr("删除"), icon: sourceIcon("delete"), onClick: () => setDeleteOpen(true) },
    ]} />}
    {deleteOpen && savedTask && <AutomationDeleteDialog name={savedTask.name} pending={pending === "delete"} onClose={() => { if (pending !== "delete") setDeleteOpen(false); }} onConfirm={() => void remove()} />}
  </div>;
}

function AutomationTargetPicker({ editor, taskId, value, label, allowNewDedicated = false, onChange }: {
  editor: ThreadAutomationEditor; taskId?: string; value: string; label: string; allowNewDedicated?: boolean; onChange: (id: string, title?: string) => void;
}) {
  const { t: tr, formatMessage } = useI18n();
  const allConversations = useAppStore(state => state.conversations);
  const projects = useAppStore(state => state.recentWorkspaces);
  const [tasks, setTasks] = useState<ScheduledTaskEntry[]>([]);
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const localChats = allConversations.filter(conversation => !conversation.archived && !conversation.parentConversationId && conversation.conversationType !== "side_chat"
    && conversation.environment !== "remote" && conversation.environment !== "ssh" && !["subagent", "pull_request_fix_automation", "aeon"].includes(conversation.threadSource ?? ""));
  const close = () => {
    setOpen(false);
    if (trigger.current?.isConnected) trigger.current.focus({ preventScroll: true });
  };
  useEffect(() => {
    if (!open) return;
    search.current!.focus();
    let cancelled = false;
    setLoading(true); setError("");
    void loadThreadAutomations({ ...editor.owner, schedulerScope: "global" }).then(tasks => {
      if (!cancelled) setTasks(tasks);
    }).catch(error => { if (!cancelled) setError(errorMessage(error)); }).finally(() => { if (!cancelled) setLoading(false); });
    const outside = (event: MouseEvent) => { if (!root.current!.contains(event.target as Node)) setOpen(false); };
    document.addEventListener("mousedown", outside);
    return () => { cancelled = true; document.removeEventListener("mousedown", outside); };
  }, [open, editor.owner.id, editor.owner.workspaceRoot]);
  const conversations = localChats;
  const occupied = new Set(tasks.filter(task => task.id !== taskId && task.enabled && taskKind(task) === "heartbeat").map(task => task.conversation_id));
  const filtered = conversations.filter(conversation => conversation.title.toLowerCase().includes(query.toLowerCase()));
  const groups = new Map<string, ConversationMeta[]>();
  for (const conversation of filtered) {
    const project = projects.find(project => projectOwnsConversation(project, conversation));
    const group = conversation.pinned ? tr("已固定") : project?.name || (project ? workspaceDisplayName(project.path) : tr("其他聊天"));
    groups.set(group, [...(groups.get(group) ?? []), conversation]);
  }
  const groupOrder = [tr("已固定"), ...projects.map(project => project.name || workspaceDisplayName(project.path)), tr("其他聊天")];
  return <div className="automation-target-picker" ref={root}>
    <button ref={trigger} type="button" className="automation-target-trigger" aria-label={tr("定时任务目标")} title={label} aria-haspopup="dialog" aria-expanded={open}
      onClick={() => { setOpen(current => !current); setQuery(""); }}
      onKeyDown={event => {
        if (!open) return;
        if (isImeComposing(event)) {
          if (event.key === "Escape") event.stopPropagation();
          return;
        }
        if (event.key === "Escape" && !event.defaultPrevented) {
          event.preventDefault();
          event.stopPropagation();
          close();
        }
      }}><span>{label}</span><AutomationPanelSourceGlyph icon="chevronDown" /></button>
    {open && <div className="mc-dropdown-menu automation-target-menu" role="dialog" aria-label={tr("搜索聊天")} onKeyDown={event => {
      if (isImeComposing(event)) {
        if (event.key === "Escape") event.stopPropagation();
        return;
      }
      if (event.key === "Escape" && !event.defaultPrevented) { event.preventDefault(); event.stopPropagation(); close(); return; }
      if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key) || event.target instanceof HTMLInputElement && event.key !== "ArrowDown") return;
      event.preventDefault();
      const buttons = Array.from(root.current!.querySelectorAll<HTMLButtonElement>('.automation-target-menu button:not([disabled])'));
      if (buttons.length === 0) return;
      const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
      buttons[event.key === "Home" ? 0 : event.key === "End" ? buttons.length - 1 : (index + (event.key === "ArrowDown" ? 1 : -1) + buttons.length) % buttons.length].focus();
    }}>
      <label className="automation-chat-search"><AutomationPanelSourceGlyph icon="search" /><input ref={search} value={query} onChange={event => setQuery(event.target.value)} aria-label={tr("搜索聊天")} placeholder={tr("搜索聊天")} /></label>
      <div className="automation-chat-options">
        <button type="button" aria-pressed={value === "" && label === tr("每次新建聊天")} onClick={() => { onChange(""); close(); }}><span>{tr("每次新建聊天")}</span>{value === "" && label === tr("每次新建聊天") && <AutomationPanelSourceGlyph icon="check" />}</button>
        {allowNewDedicated && !taskId && (
          <button
            type="button"
            data-testid="automation-destination-new-dedicated"
            aria-pressed={value === "" && label === formatMessage({ id: "settings.automations.destination.newDedicatedChat" })}
            onClick={() => { onChange("__dedicated__"); close(); }}
          >
            <span>{formatMessage({ id: "settings.automations.destination.newDedicatedChat" })}</span>
            {value === "" && label === formatMessage({ id: "settings.automations.destination.newDedicatedChat" }) && <AutomationPanelSourceGlyph icon="check" />}
          </button>
        )}
        {[...groups].sort(([left], [right]) => groupOrder.indexOf(left) - groupOrder.indexOf(right)).map(([group, chats]) => <div key={group} role="group" aria-label={group}><div className="automation-chat-group">{group}</div>{chats.map(conversation => <button key={conversation.id} type="button" aria-pressed={value === conversation.id}
          disabled={loading || Boolean(error) || !Boolean(conversation.executionCwd || conversation.worktreePath || conversation.workspaceRoot || conversation.id === editor.owner.id) || occupied.has(conversation.id)} title={occupied.has(conversation.id) ? tr("此聊天已有运行中的定时任务") : conversation.title}
          onClick={() => { onChange(conversation.id, conversation.title); close(); }}><span>{conversation.title}</span>{value === conversation.id && <AutomationPanelSourceGlyph icon="check" />}</button>)}</div>)}
        {value && !conversations.some(conversation => conversation.id === value) && <button type="button" disabled aria-pressed="true"><span>{label}</span><AutomationPanelSourceGlyph icon="check" /></button>}
        {!filtered.length && <p>{tr("没有匹配的聊天")}</p>}
        {loading && <p role="status">{tr("正在读取定时任务…")}</p>}{error && <p role="alert">{error}</p>}
      </div>
    </div>}
  </div>;
}

function AutomationDeleteDialog({ name, pending, onClose, onConfirm }: { name: string; pending: boolean; onClose: () => void; onConfirm: () => void }) {
  const { t: tr } = useI18n();
  const id = useId();
  const ref = useFocusTrap(true);
  useWorkbenchFocusGuard(true);
  return createPortal(<div className="mc-dialog-backdrop automation-dialog-backdrop" role="presentation" onClick={onClose}>
    <div ref={ref} className="mc-dialog-panel automation-dialog automation-delete-dialog" role="dialog" aria-modal="true" aria-labelledby={id} aria-describedby={`${id}-description`} tabIndex={-1}
      onClick={event => event.stopPropagation()} onKeyDown={event => {
        if (isImeComposing(event)) {
          if (event.key === "Escape") event.stopPropagation();
          return;
        }
        if (event.key === "Escape" && !event.defaultPrevented) { event.preventDefault(); event.stopPropagation(); onClose(); }
      }}>
      <div className="automation-dialog-heading"><h2 id={id}>{tr("删除 {name}？", { name })}</h2><p id={`${id}-description`}>{tr("这将永久删除定时任务并停止后续运行。")}</p></div>
      <div className="automation-dialog-actions"><button type="button" disabled={pending} onClick={onClose}>{tr("取消")}</button><button type="button" className="automation-danger-button" disabled={pending} onClick={onConfirm}>{pending ? tr("正在删除…") : tr("删除定时任务")}</button></div>
      {!pending && <button type="button" className="automation-dialog-close" aria-label={tr("关闭")} onClick={onClose}><span className="automation-source-icon" aria-hidden="true" style={{ maskImage: `url(${import.meta.env.BASE_URL}apps/thread-project-remove.svg)` }} /></button>}
    </div>
  </div>, document.body);
}
