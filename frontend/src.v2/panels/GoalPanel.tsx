import { useEffect, useRef, useState } from "react";
import { matchesShortcut } from "../lib/keyboard-shortcuts";
import { useAppStore } from "../stores";
import { useI18n } from "../i18n";
import { capabilityFeatureEnabled } from "../protocol/capabilities";
import { pushToast } from "../overlays/ToastContainer";
import {
  bestEffortCleanupGoalDirectory,
  cacheResolvedGoalObjective,
  materializeGoalDraftForOwner,
  prepareGoalEditor,
  readGoalEditor,
  resolveGoalObjectiveForEditor,
  updateGoalEditor,
  updateThreadGoal,
  useGoalEditor,
} from "../composer/goal-state";
import { RichComposerEditor, type ComposerInputHandle } from "../composer/RichComposerEditor";
import { GoalRevertIcon } from "../composer/goal-source-icons";
import { GoalLoadingIndicator } from "../composer/GoalLoadingIndicator";
import type { GoalMaterializeResponse } from "../protocol/api";
import "../composer/goal.css";

const noop = () => {};

export function GoalPanel({ onClose, active }: { onClose: () => void; active: boolean }) {
  const { t: tr } = useI18n();
  const owner = useAppStore(state => state.conversationId) || "";
  const goal = useAppStore(state => state.activeGoal);
  const enabled = useAppStore(state => capabilityFeatureEnabled(state.runtimeCapabilities, "goals"));
  const connected = useAppStore(state => state.isConnected && !state.pendingConversationSwitchId);
  const editor = useGoalEditor(owner);
  const input = useRef<ComposerInputHandle>(null);
  const previousObjective = useRef(goal?.text);
  const previousStatus = useRef(goal?.status);
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (goal && !readGoalEditor(owner)) prepareGoalEditor(owner, goal);
  }, [owner, goal]);
  useEffect(() => {
    if (!enabled || !connected || !goal || !editor?.loadingObjective || editor.loadError) return;
    void resolveGoalObjectiveForEditor(owner, goal.text);
  }, [enabled, connected, owner, goal?.text, editor?.loadingObjective, editor?.loadError]);
  useEffect(() => {
    if (!goal || goal.status === "complete" && previousStatus.current !== "complete"
      || previousObjective.current !== goal.text && readGoalEditor(owner)?.sourceObjective !== goal.text
        && readGoalEditor(owner)?.pendingSourceObjective !== goal.text) onClose();
    previousObjective.current = goal?.text;
    previousStatus.current = goal?.status;
  }, [owner, goal?.text, goal?.status, onClose]);
  useEffect(() => {
    if (active && enabled && !editor?.loadingObjective) input.current?.focus();
  }, [active, enabled, Boolean(editor), editor?.loadingObjective]);
  useEffect(() => {
    if (!enabled) return;
    const timer = setInterval(() => setNow(Date.now()), 60000);
    return () => clearInterval(timer);
  }, [enabled]);
  if (!enabled || !goal || !editor) return null;
  const changed = !editor.loadingObjective && !editor.loadError && editor.draft !== editor.savedObjective;
  const canSave = (
    connected
    && !editor.busy
    && !editor.loadingObjective
    && !editor.loadError
    && editor.draft.trim().length > 0
    && editor.draft.trim() !== editor.savedObjective
  );
  const save = async () => {
    if (!canSave) return;
    const capturedOwner = owner;
    const capturedSource = editor.sourceObjective;
    const objective = editor.draft.trim();
    updateGoalEditor(capturedOwner, { busy: "save" });
    let materialized: GoalMaterializeResponse | null = null;
    try {
      materialized = await materializeGoalDraftForOwner({
        owner: capturedOwner,
        objective,
        imageAttachments: [],
        pastedTextAttachments: [],
        disconnectedMessage: tr("连接已断开，无法准备目标附件。"),
      });
      const liveState = useAppStore.getState();
      const liveEditor = readGoalEditor(capturedOwner);
      if (
        (liveState.conversationId || "") !== capturedOwner
        || liveState.pendingConversationSwitchId
        || liveState.activeGoal?.text !== capturedSource
        || !liveEditor
        || liveEditor.sourceObjective !== capturedSource
      ) {
        return;
      }
      const savedReference = materialized.objective;
      updateGoalEditor(capturedOwner, { pendingSourceObjective: savedReference });
      await updateThreadGoal(capturedOwner, "set", savedReference, "active");
      materialized = null;
      if (savedReference !== objective) {
        cacheResolvedGoalObjective(capturedOwner, savedReference, objective);
      }
      if (readGoalEditor(capturedOwner)?.sourceObjective === capturedSource) {
        updateGoalEditor(capturedOwner, {
          draft: objective,
          document: undefined,
          savedObjective: objective,
          sourceObjective: savedReference,
          savedAtMs: Date.now(),
        });
      }
    } catch (error) {
      pushToast(error instanceof Error ? error.message : tr("保存目标失败"), "error");
    } finally {
      if (materialized?.attachment_directory) {
        await bestEffortCleanupGoalDirectory(capturedOwner, materialized.attachment_directory);
      }
      updateGoalEditor(capturedOwner, { busy: null, pendingSourceObjective: null });
    }
  };
  const retryLoad = () => {
    if (!connected || !goal || editor.loadingObjective) return;
    updateGoalEditor(owner, { loadError: null, loadingObjective: true });
    void resolveGoalObjectiveForEditor(owner, goal.text);
  };
  const minutes = Math.max(0, Math.floor((now - editor.savedAtMs) / 60000));
  return <div className="goal-panel" onKeyDown={event => {
    if (!event.defaultPrevented && !event.nativeEvent.isComposing && matchesShortcut(event.nativeEvent, "Mod+S")) {
      event.preventDefault(); event.stopPropagation(); if (!event.repeat) void save();
    }
  }}>
    <div className="goal-panel-toolbar">
      <span>{minutes === 0 ? tr("刚刚更新") : tr("{minutes} 分钟前更新", { minutes })}</span>
      <button type="button" className="goal-panel-revert" aria-label={tr("还原目标")} title={tr("还原目标")}
        disabled={!changed || Boolean(editor.busy)} onClick={() => updateGoalEditor(owner, { draft: editor.savedObjective, document: undefined })}><GoalRevertIcon size={16} /></button>
      <button type="button" className="goal-panel-save" disabled={!canSave} aria-busy={editor.busy === "save"}
        onClick={() => void save()}>{editor.busy === "save" && <GoalLoadingIndicator />}{tr("保存")}</button>
    </div>
    {editor.loadError && (
      <div className="goal-panel-error" role="alert" style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, padding: "8px 12px", borderBottom: "1px solid var(--border-subtle)", color: "var(--state-danger)", fontSize: "var(--text-xs)" }}>
        <span style={{ minWidth: 0, overflowWrap: "anywhere" }}>{editor.loadError}</span>
        <button type="button" className="btn-ghost" disabled={!connected || Boolean(editor.loadingObjective)} onClick={retryLoad}>{tr("重试")}</button>
      </div>
    )}
    <div className="goal-panel-editor">
      <RichComposerEditor key={owner} ref={input} value={editor.draft} document={editor.document} disabled={Boolean(editor.busy || editor.loadingObjective || editor.loadError)}
        ariaLabel={tr("目标")} placeholder={editor.loadingObjective ? tr("正在加载目标…") : tr("目标")} enterBehavior="newline" plainTextMode={false} referenceMentions={false}
        initialSelection={editor.document?.selection ?? { start: editor.draft.length, end: editor.draft.length }} initialFocus={active}
        onChange={(draft, _selection, document) => updateGoalEditor(owner, { draft, document })}
        onSelectionChange={(_draft, selection) => {
          const document = readGoalEditor(owner)?.document;
          if (document) updateGoalEditor(owner, { document: { ...document, selection } });
        }}
        onKeyDown={event => {
          if (matchesShortcut(event, "Mod+Enter")) { event.preventDefault(); if (!event.repeat) void save(); }
        }}
        onDrop={event => { if (event.dataTransfer?.files.length) event.preventDefault(); }}
        onPaste={noop} onFocusChange={noop} onCompositionChange={noop} />
    </div>
  </div>;
}
