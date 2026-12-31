import { useAppStore } from "../stores";
import { composerDraftOf, type ComposerDraft } from "../stores/composer-drafts";
import { newConversationDraftContext } from "../stores/conversation-drafts";
import { conversationWorkspacePath, uniqueMessageId } from "../stores/shared-helpers";
import type { ChatMessage, ComposerAttachment } from "../stores/types";
import { attachmentRefFromPayload, sendChatMessage } from "../chat/send-chat-message";
import { claimSubmittedDraft } from "../composer/submitted-draft-claim";
import { completeRetainedInputEdit, discardRetainedComposerInput, retainFailedComposerInput,
  retainPendingComposerInput } from "../composer/retained-composer-inputs";
import { attachComposerAppshotContext, cancelComposerUpload, captureComposerOwner, failComposerAppshot,
  findComposerAttachment, reserveComposerAppshot, uploadComposerAttachmentToOwner,
  uploadComposerFiles, type CapturedComposerOwner } from "../composer/uploads";
import { currentSettingsHost } from "../protocol/settings-host";
import { pushToast } from "../overlays/ToastContainer";
import { formatComposerAppshots } from "./appshots";
import type { AppshotShortcut, AppshotThreadTarget, AppshotsComposerApi } from "./runtime";

type Snapshot = { queued: boolean; submitting: boolean; error: string; conversationId: string | null; submittedAt: number };
type Operation = { allowWithoutAttachment: boolean; captureGeneration?: number };
type QueuedSubmit = { rawPrompt: string; revision: number };

export const quickChatThreadTarget = (attachments: readonly ComposerAttachment[]): AppshotThreadTarget | null =>
  attachments.find(item => item.miniQuickChat?.targetLatched)?.miniQuickChat?.threadTarget ?? null;

/** Quid.nR / nE: the Mini input scope lives independently of its task target. */
export function createMiniQuickChatOwner(api: AppshotsComposerApi) {
  let snapshot: Snapshot = { queued: false, submitting: false, error: "", conversationId: null, submittedAt: 0 };
  // A preview of a newly submitted task is not an explicit history selection.
  let selectedThread: AppshotThreadTarget | null = null;
  let inputOwner: CapturedComposerOwner | undefined;
  let queued: QueuedSubmit | undefined;
  let scheduled: ReturnType<typeof setTimeout> | undefined;
  let stopStore: (() => void) | undefined;
  let lastDraft = useAppStore.getState().draft;
  let revision = 0;
  let captureGeneration = 0;
  let submissionAttachments: Map<string, Operation> | undefined;
  const operations = new Map<string, Operation>();
  const listeners = new Set<() => void>();
  const publish = (patch: Partial<Snapshot>) => {
    if (patch.error) pushToast(patch.error, "error");
    const next = { ...snapshot, ...patch };
    if (next.queued === snapshot.queued && next.submitting === snapshot.submitting && next.error === snapshot.error
      && next.conversationId === snapshot.conversationId && next.submittedAt === snapshot.submittedAt) return;
    snapshot = next; for (const listener of listeners) listener();
  };
  const errorText = (reason: unknown) => reason instanceof Error ? reason.message : String(reason);
  const owner = () => inputOwner ??= captureComposerOwner();
  const attachments = () => useAppStore.getState().attachments;
  const cancelQueued = () => { queued = undefined; publish({ queued: false }); };
  const scheduleQueued = () => {
    if (!queued || operations.size || scheduled !== undefined) return;
    // uIyc.g releases the first captured request on the next task, after all
    // genuine operations have succeeded (including explicit removals).
    scheduled = setTimeout(() => {
      scheduled = undefined;
      if (!queued || operations.size) return;
      const request = queued; queued = undefined; publish({ queued: false });
      void submitNow(request).catch(reason => publish({ error: errorText(reason) }));
    }, 0);
  };
  const settle = (id: string, succeeded: boolean) => {
    if (!operations.delete(id)) return;
    if (!succeeded) cancelQueued();
    else scheduleQueued();
  };
  const reconcile = () => {
    const state = useAppStore.getState();
    if (lastDraft !== state.draft) { lastDraft = state.draft; revision++; }
    for (const attachment of state.attachments) {
      if (attachment.status === "uploading" && !operations.has(attachment.id)) {
        operations.set(attachment.id, { allowWithoutAttachment: false });
      }
    }
    for (const [id, operation] of operations) {
      const attachment = findComposerAttachment(id);
      if (!attachment) settle(id, operation.allowWithoutAttachment);
      else if (attachment.status !== "uploading") settle(id, attachment.status === "ready");
    }
  };
  const checkedTarget = () => {
    const target = quickChatThreadTarget(attachments()) ?? selectedThread;
    if (target && target.hostId !== currentSettingsHost().id) {
      throw new Error("This QuickChat target host is not connected to the Mini window.");
    }
    return target;
  };
  const destinationWorkspace = (conversationId: string) =>
    conversationWorkspacePath(useAppStore.getState().conversations.find(item => item.id === conversationId));
  const resolveDestination = async (): Promise<string | null> => {
    const target = checkedTarget();
    if (target) {
      const conversation = useAppStore.getState().conversations.find(row => row.id === target.conversationId);
      if (conversation?.archived || (target === selectedThread && !conversation)) {
        throw new Error("This QuickChat conversation is no longer available.");
      }
      return target.conversationId;
    }
    const input = owner();
    let state = useAppStore.getState();
    const context = state.conversationDrafts[input.draftId!];
    let destinationId = context.quickChatDestinationDraftId;
    if (!destinationId) {
      // Reuse MiniCode's real projectless create/model/permission chain, while
      // keeping the visible Mini composer in its original persistent scope.
      const destination = newConversationDraftContext(state, "", false, { appMode: "cowork" });
      destinationId = destination.id;
      useAppStore.setState(current => ({
        conversationDrafts: { ...current.conversationDrafts,
          [input.draftId!]: { ...current.conversationDrafts[input.draftId!], quickChatDestinationDraftId: destination.id },
          [destination.id]: destination },
        workspaceComposerDrafts: { ...current.workspaceComposerDrafts, [destination.id]: composerDraftOf(current) },
      }));
      state = useAppStore.getState();
    }
    return await state.materializeConversationDraft(destinationId);
  };
  const captureTargetOwner = async (): Promise<CapturedComposerOwner | null> => {
    const conversationId = await resolveDestination();
    return conversationId ? { ...owner(), conversationId, workspaceRoot: destinationWorkspace(conversationId) } : null;
  };
  const latchTarget = (id: string) => {
    const state = useAppStore.getState();
    const attached = findComposerAttachment(id)!;
    const previous = quickChatThreadTarget(state.attachments);
    // Quid.onAddAppshotContext keeps a non-null target or an existing actual
    // context. Pending placeholders do not determine the first target.
    const target = previous || state.attachments.some(item => item.id !== id && item.appshotContext)
      ? previous : attached.miniQuickChat!.requestThreadTarget;
    for (const item of state.attachments) {
      state.updateAttachment(item.id, { miniQuickChat: {
        requestThreadTarget: item.miniQuickChat?.requestThreadTarget ?? null,
        threadTarget: target, targetLatched: true,
      } });
    }
  };
  const clearSubmittedBody = (body: ComposerDraft, submitted: ComposerDraft, clearText: boolean): ComposerDraft => ({
    ...body,
    ...(clearText && body.draft === submitted.draft ? { draft: "", richDraft: undefined } : {}),
    attachments: body.attachments.filter(item => !submitted.attachments.some(sent => sent.id === item.id)),
  });
  const submitNow = async ({ rawPrompt, revision: capturedRevision }: QueuedSubmit): Promise<boolean> => {
    if (snapshot.submitting || !rawPrompt.trim()) return false;
    const input = owner();
    const state = useAppStore.getState();
    if (!state.composerDraftsReady || !state.isConnected || operations.size) return false;
    if (state.attachments.some(item => item.status === "error")) return false;
    const captured = { ...composerDraftOf(state), draft: rawPrompt };
    const submittedAttachments = new Map(captured.attachments.map(item => [item.id, { allowWithoutAttachment: false }]));
    submissionAttachments = submittedAttachments;
    publish({ submitting: true, error: "", submittedAt: Date.now() });
    let claim: ReturnType<typeof claimSubmittedDraft> | undefined;
    let consumed = false;
    let submitted = false;
    let rejected = false;
    let preserved = false;
    let targetOwner: CapturedComposerOwner | null = null;
    const userMessageId = uniqueMessageId("u");
    let message: ChatMessage | undefined;
    const preserve = (reason?: string) => {
      if (!consumed || preserved || !targetOwner || !message) return;
      if (claim?.canRestore()) {
        useAppStore.setState({ ...captured, attachments: captured.attachments.map(item => ({ ...item,
          ...(item.localFile && item.dataUrl?.startsWith("blob:") ? { dataUrl: URL.createObjectURL(item.localFile) } : {}),
        })) });
        discardRetainedComposerInput(userMessageId);
      } else retainFailedComposerInput({
        owner: { kind: "conversation", id: targetOwner.conversationId, workspaceRoot: targetOwner.workspaceRoot },
        message: { ...message, failureMessage: reason }, draft: captured, comments: [],
      });
      preserved = true;
    };
    try {
      targetOwner = await captureTargetOwner();
      if (!targetOwner) return false;
      publish({ conversationId: targetOwner.conversationId });
      // A first Appshot can target an existing thread after earlier file
      // uploads began. Transfer their actual local bytes to that real owner.
      for (const item of captured.attachments) if (item.conversationId !== targetOwner.conversationId) {
        const operation = submittedAttachments.get(item.id)!;
        if (operation.allowWithoutAttachment) continue;
        if (!await uploadComposerAttachmentToOwner(item.id, targetOwner) && !operation.allowWithoutAttachment) return false;
      }
      const ready = captured.attachments.map(item => findComposerAttachment(item.id))
        .filter((item): item is ComposerAttachment => Boolean(item));
      if (ready.some(item => item.status !== "ready" || !item.attachment)) return false;
      captured.attachments = ready;
      const attachmentRefs = ready.flatMap(item => {
        const ref = attachmentRefFromPayload(item.attachment!);
        return ref ? [{ ...ref, dataUrl: item.type.startsWith("image/") ? item.dataUrl : undefined }] : [];
      });
      const content = rawPrompt.trim();
      const backendContent = [formatComposerAppshots(ready), content].filter(Boolean).join("\n\n");
      message = { id: userMessageId, role: "user", content, backendContent, timestamp: Date.now(),
        artifacts: [], localComposerFormat: "plain", attachmentRefs, deliveryStatus: "sending" };
      retainPendingComposerInput({
        owner: { kind: "conversation", id: targetOwner.conversationId, workspaceRoot: targetOwner.workspaceRoot },
        message, draft: captured, comments: [],
      });
      const clearText = revision === capturedRevision;
      useAppStore.setState(current => ({
        ...clearSubmittedBody(composerDraftOf(current), captured, clearText),
        workspaceComposerDrafts: Object.fromEntries(Object.entries(current.workspaceComposerDrafts)
          .map(([id, body]) => [id, clearSubmittedBody(body, captured, clearText)])),
        conversationWorkbenchStates: Object.fromEntries(Object.entries(current.conversationWorkbenchStates)
          .map(([id, body]) => [id, { ...body, ...clearSubmittedBody(body, captured, clearText) }])),
      }));
      consumed = true;
      claim = claimSubmittedDraft({ conversationId: "", draftId: input.draftId, workspaceRoot: input.workspaceRoot,
        userMessageId, selectedCommand: () => null });
      const accepted = await sendChatMessage({
        conversationId: targetOwner.conversationId, displayContent: content, backendContent,
        attachments: ready.map(item => item.attachment!), attachmentRefs, userMessageId, userMessageFormat: "plain",
        awaitAdmission: true, allowWhileStreaming: true, busyBehavior: "queue",
        onSubmitted: () => { submitted = true; },
        onModelAccepted: () => completeRetainedInputEdit(userMessageId),
        onRejected: reason => { rejected = true; preserve(reason); publish({ error: reason ?? "" }); },
      });
      if (accepted) completeRetainedInputEdit(userMessageId);
      else if (!submitted || rejected) preserve();
      if (submitted || accepted) useAppStore.setState(current => ({ conversationDrafts: { ...current.conversationDrafts,
        [input.draftId!]: { ...current.conversationDrafts[input.draftId!], quickChatDestinationDraftId: undefined } } }));
      return accepted;
    } catch (reason) {
      if (!submitted) preserve(errorText(reason));
      publish({ error: errorText(reason) });
      return false;
    } finally {
      submissionAttachments = undefined;
      claim?.release(); publish({ submitting: false });
    }
  };
  return {
    getSnapshot: () => snapshot,
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    start() { lastDraft = useAppStore.getState().draft; stopStore = useAppStore.subscribe(reconcile); reconcile(); },
    stop() { stopStore?.(); stopStore = undefined; if (scheduled !== undefined) clearTimeout(scheduled); scheduled = undefined; cancelQueued(); },
    async attachShortcut(request: AppshotShortcut): Promise<boolean> {
      const state = await api.get();
      if (!state.quickChatEnabled || !state.hasAcceptedIntro) return false;
      if (request.threadTarget && request.threadTarget.hostId !== currentSettingsHost().id) {
        publish({ error: "This QuickChat target host is not connected to the Mini window." }); return false;
      }
      const input = owner(), id = `appshot-${crypto.randomUUID()}`;
      const generation = captureGeneration;
      operations.set(id, { allowWithoutAttachment: false, captureGeneration: generation });
      if (!reserveComposerAppshot(id, request.target, input, () => {
        void api.cancelCapture(id).catch(reason => publish({ error: errorText(reason) }));
      })) { settle(id, false); return false; }
      const latched = attachments().find(item => item.miniQuickChat?.targetLatched)?.miniQuickChat;
      useAppStore.getState().updateAttachment(id, { miniQuickChat: { requestThreadTarget: request.threadTarget,
        threadTarget: latched?.threadTarget ?? null, targetLatched: Boolean(latched) } });
      try {
        const workspaceRoot = request.threadTarget ? destinationWorkspace(request.threadTarget.conversationId) : input.workspaceRoot;
        const context = await api.capture({ id, target: request.target, workspaceRoot });
        if (generation !== captureGeneration) return false;
        if (!attachComposerAppshotContext(id, context)) return false;
        latchTarget(id);
        const destination = await captureTargetOwner();
        if (!destination) {
          const context = useAppStore.getState().conversationDrafts[input.draftId!];
          const error = context.quickChatDestinationDraftId
            ? useAppStore.getState().conversationDrafts[context.quickChatDestinationDraftId].selectionError : null;
          failComposerAppshot(id, error ?? "会话尚未创建，应用快照已保留，可重试。");
          settle(id, false); return false;
        }
        return await uploadComposerAttachmentToOwner(id, destination);
      } catch (reason) {
        const operation = operations.get(id);
        if (!findComposerAttachment(id) && (!operation || operation.allowWithoutAttachment)) return false;
        failComposerAppshot(id, errorText(reason)); settle(id, false);
        publish({ error: errorText(reason) }); return false;
      } finally { reconcile(); }
    },
    addFiles(files: File[]) {
      const input = owner();
      const prior = attachments();
      const latched = prior.find(item => item.miniQuickChat?.targetLatched)?.miniQuickChat;
      uploadComposerFiles(files, undefined, { ...input, resolveConversationId: resolveDestination });
      if (latched) for (const item of attachments()) if (!prior.some(previous => previous.id === item.id)) {
        useAppStore.getState().updateAttachment(item.id, { miniQuickChat: {
          requestThreadTarget: null, threadTarget: latched.threadTarget, targetLatched: true,
        } });
      }
      reconcile();
    },
    removeAttachment(id: string) {
      const removed = attachments().find(item => item.id === id);
      const operation = operations.get(id);
      if (operation) operation.allowWithoutAttachment = true;
      const submitted = submissionAttachments?.get(id);
      if (submitted) submitted.allowWithoutAttachment = true;
      cancelComposerUpload(id); useAppStore.getState().removeAttachment(id);
      const remaining = attachments();
      const hasActualAttachments = remaining.some(item => item.appshotContext || !item.captureId);
      if (removed?.appshotContext && !hasActualAttachments) {
        // Quid.tz / ZwwR.v discard captures from the cleared generation.
        // Explicit removal releases the queued prompt without those captures.
        captureGeneration++;
        for (const [pendingId, pending] of operations) if (pending.captureGeneration !== undefined) {
          const attachment = findComposerAttachment(pendingId);
          if (!attachment?.appshotContext) {
            pending.allowWithoutAttachment = true;
            cancelComposerUpload(pendingId); useAppStore.getState().removeAttachment(pendingId);
          }
        }
      }
      if (!hasActualAttachments && (removed?.appshotContext || operations.size === 0)) {
        for (const item of attachments()) if (item.miniQuickChat) useAppStore.getState().updateAttachment(item.id, {
          miniQuickChat: { ...item.miniQuickChat, threadTarget: null, targetLatched: false },
        });
      }
      reconcile();
    },
    selectConversation(conversationId: string | null) {
      if (snapshot.submitting) return;
      cancelQueued();
      const id = conversationId?.trim() || null;
      selectedThread = id ? { hostId: currentSettingsHost().id, conversationId: id } : null;
      if (!id) {
        const key = owner().draftId!;
        useAppStore.setState(state => {
          const input = state.conversationDrafts[key];
          if (!input?.quickChatDestinationDraftId) return state;
          return { conversationDrafts: { ...state.conversationDrafts, [key]: { ...input, quickChatDestinationDraftId: undefined } } };
        });
      }
      publish({ conversationId: id, error: "" });
    },
    requestSubmit(): boolean | Promise<boolean> {
      const rawPrompt = useAppStore.getState().draft;
      if (!rawPrompt.trim() || snapshot.submitting) return false;
      if (queued) return true;
      if (operations.size) { queued = { rawPrompt, revision }; publish({ queued: true, error: "" }); return true; }
      return submitNow({ rawPrompt, revision });
    },
  };
}
