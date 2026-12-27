import { useId, useLayoutEffect, useRef, useState, useSyncExternalStore, type CSSProperties } from "react";
import { useEscapeKey, useFocusTrap } from "../../hooks/useFocusTrap";
import { useWorkbenchFocusGuard } from "../../hooks/useWorkbenchFocusGuard";
import type { VisualizationConfirmationController, VisualizationFollowUpConfirmation } from "./visualization-confirmation";
import { VisualizationConfirmationDraft } from "./visualization-confirmation-draft";
import type { VisualizationLabels } from "./visualization-labels";
import { VisualizationPortal } from "./VisualizationPortal";
import { VisualizationPromptEditor, type VisualizationPromptCodec } from "./VisualizationPromptEditor";
import { VisualizationPreviewCloseIcon } from "./VisualizationSourceIcons";
import { observeDialogHeight } from "../../lib/dialog-height";

export function VisualizationConfirmationDialog({ controller, windowZoom, labels, style, promptCodec }: {
  controller: VisualizationConfirmationController; windowZoom: number; labels: VisualizationLabels;
  style?: CSSProperties; promptCodec: VisualizationPromptCodec;
}) {
  const confirmation = useSyncExternalStore(controller.subscribe, controller.getSnapshot, controller.getSnapshot);
  if (confirmation === null) return null;
  return <EditableConfirmation key={confirmation.prompt} confirmation={confirmation} controller={controller}
    windowZoom={windowZoom} labels={labels} style={style} promptCodec={promptCodec} />;
}

function EditableConfirmation({ confirmation, controller, windowZoom, labels, style, promptCodec }: {
  confirmation: VisualizationFollowUpConfirmation; controller: VisualizationConfirmationController;
  windowZoom: number; labels: VisualizationLabels; style?: CSSProperties; promptCodec: VisualizationPromptCodec;
}) {
  const [draft] = useState(() => new VisualizationConfirmationDraft(confirmation));
  const state = useSyncExternalStore(draft.subscribe, draft.getSnapshot, draft.getSnapshot);
  const titleId = useId();
  const dialog = useFocusTrap(true);
  useWorkbenchFocusGuard(true);
  const body = useRef<HTMLDivElement>(null);
  const json = useRef<HTMLTextAreaElement>(null);
  useEscapeKey(controller.cancel, true, dialog);
  useLayoutEffect(() => { if (state.page === "widget-state") json.current?.focus(); }, [state.page]);
  useLayoutEffect(() => observeDialogHeight(dialog.current!, body.current!), [dialog]);
  const send = () => { if (state.prompt.trim().length > 0) controller.confirm(draft.outgoingPrompt()); };
  return <VisualizationPortal windowZoom={windowZoom} style={style}>
    <div className="mc-visualization-confirmation-backdrop" onPointerDown={event => {
      if (event.target === event.currentTarget) controller.cancel();
    }} />
    <div className="mc-visualization-confirmation" ref={dialog} role="dialog" aria-modal="true"
      aria-labelledby={titleId} tabIndex={-1}>
      <button type="button" className="mc-visualization-dialog-close" aria-label={labels.closeDialog} onClick={controller.cancel}>
        <VisualizationPreviewCloseIcon className="mc-visualization-dialog-close-icon" />
      </button>
      <div ref={body}>
      <form hidden={state.page !== "prompt"} className="mc-visualization-confirmation-page" onSubmit={event => { event.preventDefault(); send(); }}>
        <div className="mc-visualization-dialog-heading">
          <div className="mc-visualization-dialog-heading-text">
          <h2 id={state.page === "prompt" ? titleId : undefined}>{confirmation.title ?? labels.followUpTitle}</h2>
          <p>{labels.followUpDescription}</p>
          </div>
        </div>
        <div className="mc-visualization-confirmation-composer"><div className="mc-visualization-composer-body">
          <div className="mc-visualization-composer-input"><VisualizationPromptEditor prompt={confirmation.prompt}
          codec={promptCodec} onChange={draft.setPrompt} onSubmit={send} label={labels.prompt} active={state.page === "prompt"} /></div>
          </div></div>
        {state.context === undefined ? null : <button type="button" className="mc-visualization-state-link" onClick={draft.viewContext}>{labels.viewState}</button>}
        <div className="mc-visualization-dialog-actions">
          <div className="mc-visualization-action-space" />
          <button type="button" className="mc-visualization-action mc-visualization-action-secondary" onClick={controller.cancel}>{labels.cancel}</button>
          <button type="submit" className="mc-visualization-action mc-visualization-action-primary" disabled={!state.prompt.trim()}>{labels.send}</button>
        </div>
      </form>
      {state.page === "widget-state" ? <div className="mc-visualization-confirmation-page">
        <div className="mc-visualization-dialog-heading"><div className="mc-visualization-dialog-heading-text">
          <h2 id={titleId}>{labels.stateTitle}</h2><p>{labels.stateDescription}</p>
        </div></div>
        <textarea ref={json} className="mc-visualization-context-editor" rows={10} spellCheck={false}
          aria-label={labels.stateJson} aria-invalid={state.parsedContext === undefined}
          value={state.contextDraft} onChange={event => draft.setContextDraft(event.target.value)} />
        {state.parsedContext === undefined ? <p className="mc-visualization-context-error" role="alert">{labels.invalidState}</p> : null}
        <div className="mc-visualization-dialog-actions">
          <button type="button" className="mc-visualization-action mc-visualization-action-ghost" disabled={state.contextDraft === draft.originalContext} onClick={draft.resetContext}>{labels.reset}</button>
          <div className="mc-visualization-action-space" />
          <button type="button" className="mc-visualization-action mc-visualization-action-secondary" onClick={draft.back}>{labels.back}</button>
          <button type="button" className="mc-visualization-action mc-visualization-action-primary" disabled={state.parsedContext === undefined} onClick={draft.apply}>{labels.apply}</button>
        </div>
      </div> : null}
      </div>
    </div>
  </VisualizationPortal>;
}
