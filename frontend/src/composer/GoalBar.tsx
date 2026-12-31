import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { AnimatePresence, motion, useIsPresent } from "motion/react";
import { useAppStore } from "../stores";
import { useI18n, type TranslationKey } from "../i18n";
import { capabilityFeatureEnabled } from "../protocol/capabilities";
import { pushToast } from "../overlays/ToastContainer";
import { synchronizeVisibleSpin } from "../components/loading-animation";
import { Tip } from "../components/Tooltip";
import { prepareGoalEditor, updateGoalEditor, updateThreadGoal, useGoalEditor } from "./goal-state";
import { GoalClearIcon, GoalExpandIcon, GoalLoadingIcon, GoalPauseIcon, GoalResumeIcon, GoalTargetIcon } from "./goal-source-icons";
import "./goal.css";

const labels: Record<string, TranslationKey> = { active: "追求目标", paused: "已暂停目标", blocked: "目标受阻",
  usage_limited: "目标用量受限", budget_limited: "目标受预算限制", complete: "目标已达成" };

const durationUnits = (["day", "hour", "minute", "second"] as const)
  .map(unit => new Intl.NumberFormat("en", { style: "unit", unit, unitDisplay: "narrow" }));

function goalDuration(seconds: number) {
  if (seconds === 0) return durationUnits[3].format(0);
  const values = [Math.floor(seconds / 86400), Math.floor(seconds / 3600) % 24, Math.floor(seconds % 3600 / 60), seconds % 60];
  return values.flatMap((value, index) => value ? [durationUnits[index].format(value)] : []).join(" ");
}

function GoalRail({ children }: { children: ReactNode }) {
  const present = useIsPresent();
  const reducedMotion = useAppStore(state => state.reducedMotion);
  return <motion.div className="composer-goal-rail" data-composer-rail data-composer-rail-placement="above"
    aria-hidden={!present || undefined} ref={node => { if (node) node.inert = !present; }}
    initial={{ gridTemplateRows: "0fr", opacity: 0 }}
    animate={{ gridTemplateRows: "1fr", opacity: 1 }}
    exit={{ gridTemplateRows: "0fr", opacity: 0 }}
    transition={{ duration: reducedMotion ? 0 : .15, ease: [.23, 1, .32, 1] }}>
    <div className="composer-goal-body">{children}</div>
  </motion.div>;
}

function GoalLoadingIndicator() {
  const element = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => synchronizeVisibleSpin(element.current!), []);
  return <span ref={element} className="composer-goal-loading animate-spin" data-loading-indicator aria-hidden="true"><GoalLoadingIcon size={12} /></span>;
}

export function GoalBar({ hidden = false }: { hidden?: boolean }) {
  const { t: tr, locale, formatMessage } = useI18n();
  const goal = useAppStore(state => state.activeGoal);
  const enabled = useAppStore(state => capabilityFeatureEnabled(state.runtimeCapabilities, "goals"));
  const owner = useAppStore(state => state.conversationId) || "";
  const disabled = useAppStore(state => !state.isConnected || Boolean(state.pendingConversationSwitchId));
  const editor = useGoalEditor(owner);
  const [now, setNow] = useState(Date.now);
  const [editOpen, setEditOpen] = useState(false);
  const [editDraft, setEditDraft] = useState("");
  const [editSaving, setEditSaving] = useState(false);
  useEffect(() => { setEditOpen(false); setEditDraft(""); setEditSaving(false); }, [owner]);
  useEffect(() => {
    if (!enabled || hidden || goal?.status !== "active") return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [enabled, hidden, goal?.status, owner]);
  if (!enabled || hidden) return null;
  if (!goal) return <AnimatePresence key={owner} initial={false} />;
  const busy = Boolean(editor?.busy);
  const targetStatus = goal.status === "active" ? "pause" : ["paused", "blocked", "usage_limited"].includes(goal.status) ? "resume" : null;
  const elapsed = Math.max(0, Math.floor((goal.timeUsedSeconds ?? 0) + (goal.status === "active" && goal.updatedAt ? (now - Date.parse(goal.updatedAt)) / 1000 : 0)));
  const duration = goalDuration(elapsed);
  const format = new Intl.NumberFormat(locale, { notation: "compact", maximumFractionDigits: 1 });
  const progress = (goal.status === "active" || goal.status === "budget_limited") && goal.tokenBudget != null
    ? `${format.format(goal.tokensUsed ?? 0)} / ${format.format(goal.tokenBudget)}` : duration;
  const openEditDialog = () => {
    prepareGoalEditor(owner, goal);
    setEditDraft(goal.text);
    setEditOpen(true);
  };
  const saveEditDialog = async () => {
    if (editSaving) return;
    const text = editDraft.trim();
    if (!text || text === goal.text) { setEditOpen(false); return; }
    setEditSaving(true);
    try {
      await updateThreadGoal(owner, "set", text, "active");
      setEditOpen(false);
    } catch (error) {
      pushToast(error instanceof Error ? error.message : tr("保存目标失败"), "error");
    } finally {
      setEditSaving(false);
    }
  };
  const apply = async (action: "pause" | "resume" | "clear") => {
    prepareGoalEditor(owner, goal);
    updateGoalEditor(owner, { busy: action === "clear" ? "clear" : "status" });
    try { await updateThreadGoal(owner, action); }
    catch (error) { pushToast(error instanceof Error ? error.message : tr("目标操作失败"), "error"); }
    finally { updateGoalEditor(owner, { busy: null }); }
  };
  return <><AnimatePresence key={owner} initial={false}><GoalRail key="goal"><div className="composer-goal-row" data-goal-status={goal.status}>
    <button type="button" className="composer-goal-summary" disabled={disabled || busy}
      onClick={openEditDialog}>
      <GoalTargetIcon size={14} className="composer-goal-icon" aria-hidden="true" />
      <div className="composer-goal-title">
      <span className="composer-goal-status">{tr(labels[goal.status] || "目标")}</span>
      <span className="composer-goal-objective">{goal.text}<span aria-hidden="true"> •</span></span>
      {progress && <span className="composer-goal-progress">{progress}</span>}
      </div>
    </button>
    <div className="composer-goal-actions">
      <Tip content={tr("清除目标")} side="top"><button type="button" aria-label={tr("清除目标")} disabled={disabled || busy} onClick={() => void apply("clear")}>
        {editor?.busy === "clear" ? <GoalLoadingIndicator /> : <GoalClearIcon size={14} />}
      </button></Tip>
      {targetStatus && <Tip content={tr(targetStatus === "pause" ? "暂停目标" : "继续目标")} side="top"><button type="button" aria-label={tr(targetStatus === "pause" ? "暂停目标" : "继续目标")}
        disabled={disabled || busy} onClick={() => void apply(targetStatus)}>
        {editor?.busy === "status" ? <GoalLoadingIndicator /> : targetStatus === "pause" ? <GoalPauseIcon size={14} /> : <GoalResumeIcon size={14} />}
      </button></Tip>}
      <Tip content={tr("编辑目标")} side="top"><button type="button" aria-label={tr("编辑目标")} disabled={disabled || busy} onClick={openEditDialog}><GoalExpandIcon size={14} /></button></Tip>
    </div>
  </div></GoalRail></AnimatePresence>
  {editOpen && (
    <div role="presentation" data-testid="goal-edit-dialog-backdrop"
      style={{ position: "fixed", inset: 0, zIndex: 1300, background: "rgba(0, 0, 0, 0.42)", display: "flex", alignItems: "center", justifyContent: "center", padding: 16 }}
      onMouseDown={event => { if (event.target === event.currentTarget && !editSaving) setEditOpen(false); }}>
      <div role="dialog" aria-modal="true" data-testid="goal-edit-dialog"
        aria-label={formatMessage({ id: "composer.threadGoal.editDialog.title", defaultMessage: "Edit goal" })}
        style={{ width: "min(480px, calc(100vw - 32px))", borderRadius: "var(--radius-lg, 12px)", border: "1px solid var(--border-subtle)", background: "var(--surface-elevated)", boxShadow: "var(--shadow-lg, 0 18px 42px rgba(0,0,0,0.28))", padding: 14, display: "flex", flexDirection: "column", gap: 10 }}
        onKeyDown={event => { if (event.key === "Escape" && !editSaving) { event.preventDefault(); event.stopPropagation(); setEditOpen(false); } }}>
        <div style={{ fontSize: 13, fontWeight: 600 }}>{formatMessage({ id: "composer.threadGoal.editDialog.title", defaultMessage: "Edit goal" })}</div>
        <textarea rows={12} autoFocus disabled={editSaving}
          aria-label={formatMessage({ id: "composer.threadGoal.editDialog.ariaLabel", defaultMessage: "Goal" })}
          value={editDraft} onChange={event => setEditDraft(event.target.value)}
          style={{ width: "100%", resize: "vertical", minHeight: 180, padding: "8px 10px", borderRadius: "var(--radius-sm, 6px)", border: "1px solid var(--border-subtle)", background: "var(--surface-page)", color: "var(--text-primary)", fontSize: 13, lineHeight: 1.45 }} />
        <div style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}>
          <button type="button" className="mc-btn-secondary" disabled={editSaving} onClick={() => setEditOpen(false)}>
            {formatMessage({ id: "composer.threadGoal.editDialog.cancel", defaultMessage: "Cancel" })}
          </button>
          <button type="button" className="mc-btn-primary" disabled={editSaving || !editDraft.trim()} onClick={() => void saveEditDialog()}>
            {formatMessage({ id: "composer.threadGoal.editDialog.save", defaultMessage: "Save" })}
          </button>
        </div>
      </div>
    </div>
  )}</>;
}
