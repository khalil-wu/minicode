import { createContext, useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { Plus, UserRound } from "../lib/icons";
import { useI18n } from "../i18n";
import { useAppStore } from "../stores";
import { runtime } from "../desktop/runtime";
import type { DiffLineComment } from "../stores/types";
import { diffFilePathsEqual } from "../chat/diffReviewState";
import { commentWorkspaceKey, diffCommentKey, diffCommentText, type DiffComment, type DiffCommentDraft, type DiffCommentPosition } from "../lib/diff-comments";
import {
  getDiffCommentScope, readDiffCommentState, subscribeDiffComments,
  saveDiffComment, removeDiffComment, setDiffCommentDraft, removeDiffCommentDraft,
} from "../lib/diff-comment-storage";
import {
  addToDiffReviewBatch,
  clearDiffReviewBatch,
  removeFromDiffReviewBatch,
  useDiffReviewBatchKeys,
} from "../lib/conversation-pr-links";
import {
  createDiffSelectionMatcher, diffCommentHunk, diffCommentPosition,
  type DiffLine, type DiffLineLocation, type DiffLineSelection,
} from "../lib/diff-comment-lines";
import { Button } from "../components/Button";
import { showConfirm } from "../overlays/DialogService";
import { pushToast } from "../overlays/ToastContainer";

const endpointKey = (position: DiffCommentPosition) => `${position.side}:${position.line}`;
export const DiffReaderOwnerContext = createContext("");

export function useDiffAnnotations({ lines, rawPatch, filePath, workspaceRoot, conversationId, enabled, sourceKey,
  approvalComments, onApprovalSave, onApprovalRemove,
}: {
  lines: DiffLine[]; rawPatch: string; filePath: string; workspaceRoot?: string; conversationId?: string | null;
  enabled: boolean; approvalComments?: DiffLineComment[];
  sourceKey: string;
  onApprovalSave?: (comment: DiffLineComment, previous?: DiffLineComment) => void;
  onApprovalRemove?: (position: DiffCommentPosition) => void;
}) {
  const currentConversation = useAppStore(state => state.conversationId);
  const draftId = useAppStore(state => state.activeConversationDraftId);
  const workingDirectory = useAppStore(state => state.workingDirectory);
  const sourceWorkspaceRoot = workspaceRoot ?? workingDirectory;
  const workspaceKey = commentWorkspaceKey(sourceWorkspaceRoot);
  const scope = getDiffCommentScope(conversationId === undefined ? currentConversation || draftId : conversationId, sourceWorkspaceRoot);
  const snapshot = useSyncExternalStore(subscribeDiffComments, () => readDiffCommentState(scope));
  const batchKeys = useDiffReviewBatchKeys(scope);
  const batchKeySet = useMemo(() => new Set(batchKeys), [batchKeys]);
  const activeBatchCount = useMemo(
    () => snapshot.comments.filter((comment) => batchKeySet.has(diffCommentKey(comment))).length,
    [snapshot.comments, batchKeySet],
  );
  const baseOwnerId = `${useContext(DiffReaderOwnerContext)}::${sourceKey}`;
  const [selection, setSelection] = useState<DiffLineSelection | null>(null);
  const selectionMatches = useMemo(() => createDiffSelectionMatcher(lines), [lines]);
  const anchor = useRef<DiffLineLocation | null>(null);
  const dragging = useRef<DiffLineSelection | null>(null);
  const suppressClick = useRef(false);
  const approval = approvalComments !== undefined;
  const ownerId = approval ? `${baseOwnerId}::approval` : baseOwnerId;
  const approvalRequestKey = approval ? sourceKey.split(":").slice(0, 2).join(":") : "";
  const [approvalDrafts, setApprovalDrafts] = useState<Record<string, DiffCommentDraft>>({});
  const approvalDraftsRef = useRef(approvalDrafts);
  approvalDraftsRef.current = approvalDrafts;
  useEffect(() => {
    if (!approval) return;
    setApprovalDrafts({});
    approvalDraftsRef.current = {};
  }, [approval, scope, approvalRequestKey]);
  const activeDraftStore = approval ? approvalDrafts : snapshot.drafts;
  const writeDraft = (draft: DiffCommentDraft) => {
    if (approval) {
      setApprovalDrafts((current) => {
        const next = { ...current, [draft.key]: draft };
        approvalDraftsRef.current = next;
        return next;
      });
      return;
    }
    setDiffCommentDraft(scope, draft);
  };
  const deleteDraft = (key: string) => {
    if (approval) {
      setApprovalDrafts((current) => {
        if (!Object.prototype.hasOwnProperty.call(current, key)) return current;
        const next = { ...current };
        delete next[key];
        approvalDraftsRef.current = next;
        return next;
      });
      return;
    }
    removeDiffCommentDraft(scope, key);
  };
  const comments: DiffComment[] = approval ? approvalComments.map(comment => ({
    type: "comment", content: [{ content_type: "text", text: comment.content }], position: comment.position,
    localDiffHunk: comment.localDiffHunk, localWorkspaceRoot: comment.localWorkspaceRoot,
  })) : snapshot.comments;
  const fileComments = comments.filter(comment => diffFilePathsEqual(comment.position.path, filePath, sourceWorkspaceRoot)
    && (comment.localWorkspaceRoot == null || commentWorkspaceKey(comment.localWorkspaceRoot) === workspaceKey));
  const drafts = Object.values(activeDraftStore).filter(draft => draft.ownerId === ownerId
    && draft.localWorkspaceRoot != null && commentWorkspaceKey(draft.localWorkspaceRoot) === workspaceKey);

  const clearSelection = () => { setSelection(null); anchor.current = null; dragging.current = null; };
  useEffect(clearSelection, [scope, filePath, rawPatch, workspaceKey]);

  const openSelection = (range: DiffLineSelection) => {
    if (!enabled) return;
    const position = diffCommentPosition(filePath, range, lines);
    setSelection(range);
    const existing = fileComments.find(comment => endpointKey(comment.position) === endpointKey(position));
    if (existing) {
      const selector = `.mc-diff-comment-annotation[data-diff-comment-side="${position.side}"][data-diff-comment-line="${position.line}"]`;
      const card = typeof document !== "undefined" ? document.querySelector<HTMLElement>(selector) : null;
      if (card) {
        card.scrollIntoView?.({ block: "nearest" });
        const input = card.querySelector<HTMLTextAreaElement>("textarea");
        input?.focus({ preventScroll: true });
      }
      return;
    }
    const key = `${ownerId}:${workspaceKey}:${filePath}:${endpointKey(position)}`;
    const existingDrafts = approval ? approvalDraftsRef.current : readDiffCommentState(scope).drafts;
    if (existingDrafts[key]) return;
    writeDraft({ key, ownerId, position, text: "", localWorkspaceRoot: sourceWorkspaceRoot,
      localDiffHunk: diffCommentHunk(rawPatch, position) });
  };
  const openSelectionRef = useRef(openSelection);
  openSelectionRef.current = openSelection;
  useEffect(() => {
    const release = () => {
      const range = dragging.current;
      if (!range) return;
      dragging.current = null;
      suppressClick.current = true;
      openSelectionRef.current(range);
    };
    const cancel = () => { dragging.current = null; };
    document.addEventListener("pointerup", release);
    document.addEventListener("pointercancel", cancel);
    return () => { document.removeEventListener("pointerup", release); document.removeEventListener("pointercancel", cancel); };
  }, []);

  const save = (comment: DiffComment, previous?: DiffComment, options?: { addToBatch?: boolean }) => {
    if (approval) {
      const old = previous && approvalComments.find(candidate => candidate.position === previous.position);
      onApprovalSave!({ filePath, position: comment.position, content: diffCommentText(comment),
        localDiffHunk: comment.localDiffHunk, localWorkspaceRoot: comment.localWorkspaceRoot }, old);
    } else {
      // The source marks a newly submitted local Git annotation, keeping its provenance on edits.
      if (!previous && sourceKey.startsWith("git:") && currentConversation && scope === currentConversation && !runtime()?.remoteHost) {
        comment = { ...comment, localGitReviewDraft: true };
      }
      saveDiffComment(scope, comment, previous);
      if (options?.addToBatch) {
        addToDiffReviewBatch(scope, diffCommentKey(comment));
      }
    }
    clearSelection();
  };
  const remove = (comment: DiffComment) => {
    const key = diffCommentKey(comment);
    if (approval) onApprovalRemove!(comment.position);
    else {
      removeDiffComment(scope, key);
      removeFromDiffReviewBatch(scope, key);
    }
    clearSelection();
  };
  const enter = (location: DiffLineLocation) => {
    if (dragging.current) {
      dragging.current = { start: dragging.current.start, end: location };
      setSelection(dragging.current);
    }
  };
  const utility = (location: DiffLineLocation) => enabled ? <DiffCommentUtility location={location}
    selected={selectionMatches(selection, location)}
    onPointerDown={event => {
      if (event.button !== 0) return;
      event.preventDefault();
      const start = event.shiftKey && anchor.current ? anchor.current : location;
      anchor.current = start;
      dragging.current = { start, end: location };
      suppressClick.current = false;
      setSelection(dragging.current);
    }}
    onClick={event => {
      if (suppressClick.current) { suppressClick.current = false; return; }
      const start = event.shiftKey && anchor.current ? anchor.current : location;
      anchor.current = start;
      openSelection({ start, end: location });
    }} /> : null;

  const render = (locations: DiffLineLocation[]) => <>
    {fileComments.filter(comment => locations.some(location => location.side === comment.position.side && location.line === comment.position.line))
      .map(comment => {
        const commentKey = diffCommentKey(comment);
        const key = `${ownerId}:edit:${commentKey}`;
        return <DiffCommentCard key={commentKey} comment={comment} text={activeDraftStore[key]?.text} disabled={!enabled}
          inBatchReview={!approval && batchKeySet.has(commentKey)}
          onTextChange={text => writeDraft({ key, ownerId, position: comment.position, text,
            localWorkspaceRoot: comment.localWorkspaceRoot, localDiffHunk: comment.localDiffHunk })}
          onSave={text => { save({ ...comment, content: [{ content_type: "text", text }] }, comment); deleteDraft(key); }}
          onClose={() => deleteDraft(key)}
          onRemove={() => { remove(comment); deleteDraft(key); }}
          onDismiss={() => { remove(comment); deleteDraft(key); }} />;
      })}
    {drafts.filter(draft => !draft.key.startsWith(`${ownerId}:edit:`) && locations.some(location => location.side === draft.position.side && location.line === draft.position.line))
      .map(draft => <DiffCommentCard key={draft.key} position={draft.position} text={draft.text} disabled={!enabled}
        batchCount={approval ? undefined : activeBatchCount}
        onTextChange={text => writeDraft({ ...draft, text })}
        onSave={text => {
          save({ type: "comment", content: [{ content_type: "text", text }], position: draft.position,
            localWorkspaceRoot: draft.localWorkspaceRoot, localDiffHunk: draft.localDiffHunk });
          deleteDraft(draft.key);
        }}
        onSaveToReview={approval ? undefined : (text => {
          save({ type: "comment", content: [{ content_type: "text", text }], position: draft.position,
            localWorkspaceRoot: draft.localWorkspaceRoot, localDiffHunk: draft.localDiffHunk }, undefined, { addToBatch: true });
          deleteDraft(draft.key);
        })}
        onClose={() => { deleteDraft(draft.key); clearSelection(); }} />)}
  </>;
  return { utility, enter, render,
    requestChanges: (location?: DiffLineLocation) => { if (location) openSelection({ start: location, end: location }); },
    positions: [...fileComments.map(comment => comment.position), ...drafts.map(draft => draft.position)],
    selected: (location: DiffLineLocation) => selectionMatches(selection, location) };
}

export type DiffAnnotations = ReturnType<typeof useDiffAnnotations>;

function DiffCommentUtility({ location, selected, onPointerDown, onClick }: {
  location: DiffLineLocation; selected: boolean;
  onPointerDown: React.PointerEventHandler<HTMLButtonElement>; onClick: React.MouseEventHandler<HTMLButtonElement>;
}) {
  const { t: tr } = useI18n();
  const label = `${location.side === "left" ? "L" : "R"}${location.line}`;
  return <button type="button" className="mc-diff-comment-utility" data-selected={selected || undefined}
    aria-label={tr("评论 {v0}", { v0: label })} title={tr("添加评论 · {v0}", { v0: label })}
    onPointerDown={onPointerDown} onClick={onClick}><Plus size={12} /></button>;
}

export function DiffReviewBatchBar({
  conversationId,
  workspaceRoot,
}: {
  conversationId?: string | null;
  workspaceRoot?: string;
}) {
  const { locale } = useI18n();
  const isEn = locale === "en-US";
  const currentConversation = useAppStore((state) => state.conversationId);
  const draftId = useAppStore((state) => state.activeConversationDraftId);
  const currentWorkspace = useAppStore((state) => state.workingDirectory);
  const scope = getDiffCommentScope(
    conversationId === undefined ? currentConversation || draftId : conversationId,
    workspaceRoot ?? currentWorkspace,
  );
  const snapshot = useSyncExternalStore(subscribeDiffComments, () => readDiffCommentState(scope));
  const batchKeys = useDiffReviewBatchKeys(scope);
  const batchSet = useMemo(() => new Set(batchKeys), [batchKeys]);
  const pendingComments = useMemo(
    () => snapshot.comments.filter((comment) => batchSet.has(diffCommentKey(comment))),
    [snapshot.comments, batchSet],
  );
  if (pendingComments.length === 0) return null;

  const submitReview = () => {
    clearDiffReviewBatch(scope);
    window.dispatchEvent(new Event("composer:focus"));
    pushToast(
      isEn
        ? `${pendingComments.length} review comment(s) ready to send in composer`
        : `已将 ${pendingComments.length} 条评审评论汇总至输入框，可直接发送`,
      "info",
      3200,
    );
  };

  const discardReview = async () => {
    const confirmed = await showConfirm({
      title: isEn ? "Dismiss pending review comments?" : "要移除所有待提交的评审评论吗？",
      message: isEn
        ? `This removes ${pendingComments.length} pending review comment(s) from the diff view.`
        : `这将从 Diff 视图中移除 ${pendingComments.length} 条待提交的评审评论。`,
      confirmLabel: isEn ? "Dismiss all" : "全部移除",
      cancelLabel: isEn ? "Cancel" : "取消",
      danger: true,
    });
    if (!confirmed) return;
    for (const comment of pendingComments) {
      removeDiffComment(scope, diffCommentKey(comment));
    }
    clearDiffReviewBatch(scope);
  };

  return (
    <div className="mc-diff-review-batch-bar" data-testid="diff-review-batch-bar" role="status">
      <span className="mc-diff-review-batch-copy">
        {isEn
          ? `Review in progress · ${pendingComments.length} pending`
          : `批量评审中 · ${pendingComments.length} 条待提交评论`}
      </span>
      <div className="mc-diff-review-batch-actions">
        <Button variant="ghost" size="sm" onClick={() => void discardReview()}>
          {isEn ? "Discard review" : "放弃评审"}
        </Button>
        <Button variant="primary" size="sm" onClick={submitReview}>
          {isEn ? `Submit review (${pendingComments.length})` : `提交评审 (${pendingComments.length})`}
        </Button>
      </div>
    </div>
  );
}

function DiffCommentCard({
  comment,
  position = comment!.position,
  text: controlledText,
  onTextChange,
  onSave,
  onSaveToReview,
  onRemove,
  onDismiss,
  onClose,
  disabled = false,
  batchCount,
  inBatchReview = false,
}: {
  comment?: DiffComment;
  position?: DiffCommentPosition;
  text?: string;
  onTextChange?: (text: string) => void;
  onSave: (text: string) => void;
  onSaveToReview?: (text: string) => void;
  onRemove?: () => void;
  onDismiss?: () => void;
  onClose?: () => void;
  disabled?: boolean;
  batchCount?: number;
  inBatchReview?: boolean;
}) {
  const { t: tr, locale } = useI18n();
  const isEn = locale === "en-US";
  const commentBody = comment ? diffCommentText(comment) : "";
  const [text, setText] = useState(commentBody);
  const [editing, setEditing] = useState(!comment || (controlledText !== undefined && controlledText !== commentBody));
  useEffect(() => {
    if (comment && !editing) {
      setText(commentBody);
    }
  }, [comment, commentBody, editing]);
  const value = controlledText ?? text;
  const field = useRef<HTMLTextAreaElement>(null);
  const label = `${position.side === "left" ? "L" : "R"}${position.line}`;
  const start = `${(position.start_side ?? position.side) === "left" ? "L" : "R"}${position.start_line ?? position.line}`;
  const location = start === label ? label : `${start}–${label}`;
  useEffect(() => {
    const element = field.current!;
    element.style.height = "0px";
    element.style.height = `${Math.max(element.scrollHeight, 48)}px`;
  }, [value]);
  const change = (next: string) => { if (onTextChange) onTextChange(next); else setText(next); };
  const cancel = () => {
    if (comment) {
      if (onClose) {
        onClose();
      } else {
        setText(commentBody);
      }
      setEditing(false);
      field.current?.blur();
    } else {
      onClose!();
    }
  };
  const submit = () => {
    if (!value.trim()) return;
    onSave(value);
    setEditing(false);
    field.current?.blur();
  };
  const submitToBatchReview = () => {
    if (!value.trim() || !onSaveToReview) return;
    onSaveToReview(value);
    setEditing(false);
    field.current?.blur();
  };
  const handleDismiss = async () => {
    if (!onDismiss) return;
    const confirmed = await showConfirm({
      title: isEn ? "Dismiss this review comment?" : "要隐藏这条评审评论吗？",
      message: isEn
        ? "This removes the comment from the diff view while keeping it in the conversation history."
        : "这将从 Diff 视图中移除该评审评论，但会保留在对话历史中。",
      confirmLabel: isEn ? "Dismiss" : "隐藏",
      cancelLabel: tr("取消"),
      danger: false,
    });
    if (confirmed) onDismiss();
  };
  const batchButtonLabel = (batchCount ?? 0) > 0
    ? (isEn ? "Add to review" : "加入评审")
    : (isEn ? "Start your review" : "开始评审");
  return <div className="mc-diff-comment-annotation" data-diff-comment-side={position.side} data-diff-comment-line={position.line} data-batch-review={inBatchReview ? "true" : undefined}>
    <div className="mc-diff-comment-card">
      <div className="mc-diff-comment-header">
        <span className="mc-diff-comment-avatar" aria-hidden="true"><UserRound size={14} /></span>
        <span>{tr("你")}</span>
        {inBatchReview && (
          <span className="mc-diff-comment-batch-badge" data-testid="diff-comment-batch-badge">
            {isEn ? "Pending review" : "待评审"}
          </span>
        )}
        <span className="mc-diff-comment-location">{start === label
          ? tr("第 {line} 行的本地评论", { line: label })
          : tr("第 {startLine} 至 {endLine} 行的本地评论", { startLine: start, endLine: label })}</span>
      </div>
      <textarea ref={field} aria-label={tr("评论 {v0}", { v0: location })} placeholder={tr("添加一条评论…")}
        value={value} readOnly={disabled} autoFocus={!comment} rows={2}
        onChange={event => change(event.target.value)} onFocus={() => setEditing(true)}
        onBlur={event => { if (comment && value === diffCommentText(comment) && !event.currentTarget.parentElement?.contains(event.relatedTarget as Node)) setEditing(false); }}
        onKeyDown={event => {
          if (event.nativeEvent.isComposing || event.keyCode === 229) return;
          if (event.key === "Escape") { event.preventDefault(); cancel(); }
          if (event.key === "Enter" && !event.shiftKey && !disabled) { event.preventDefault(); submit(); }
        }} />
      {!disabled && <div className="mc-diff-comment-footer">
        {onRemove && <Button variant={editing ? "danger" : "ghost"} size="sm" onClick={onRemove}>{tr("删除")}</Button>}
        {comment && onDismiss && (
          <Button variant="ghost" size="sm" onClick={() => void handleDismiss()}>
            {isEn ? "Dismiss" : "隐藏评论"}
          </Button>
        )}
        <span className="flex-1" />
        {editing && <>
          <Button variant="ghost" size="sm" onClick={cancel}>{tr("取消")}</Button>
          {!comment && onSaveToReview && (
            <Button variant="secondary" size="sm" disabled={!value.trim()} onClick={submitToBatchReview}>
              {batchButtonLabel}
            </Button>
          )}
          <Button variant="primary" size="sm" disabled={!value.trim()} onClick={submit}>{comment ? tr("保存") : tr("评论")}</Button>
        </>}
      </div>}
    </div>
  </div>;
}
