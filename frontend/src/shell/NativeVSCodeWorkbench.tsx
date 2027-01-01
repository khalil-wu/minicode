import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { desktop, runtime, subscribeRuntimeUpdates, type VSCodeDraftMigrationAdmission, type VSCodeDraftMigrationEvent, type VSCodeDraftMigrationScope, type VSCodeWorkbenchState, type VSCodeWorkspaceFolderRequest, type VSCodeWorkbenchChrome, type VSCodeWorkbenchShellAction, type VSCodeWorkbenchBounds as Bounds } from "../desktop/runtime";
import { type Translate, useI18n } from "../i18n";
import { isImeComposingEvent } from "../hooks/useFocusTrap";
import { useAppStore } from "../stores";
import { cachedEditorDrafts, flushEditorDrafts, readEditorDraftMigrationReceipts, reserveEditorDraftMigration, updateEditorDraftMigrationReceipt } from "../stores/editor-drafts";
import { editorWorkspaceKey, persistEditorTabs, restoreWorkspaceEditorDrafts } from "../stores/shared-helpers";
import { draftWindowOwnerId } from "../stores/draft-window-owner";
import { workspaceRequestOwner, workspaceSessionId, workspaceViewRoot } from "../protocol/workspace-owner";
import type { EditorOpenRequest, FileTreeRevealRequest } from "../stores/types";
import { workspaceRootsEqual } from "../lib/workspace-path";
import { pushToast } from "../overlays/ToastContainer";
import { activateEmptyWorkspace, activateWorkspaceFolder } from "../workspace/open-workspace-folder";
import "./NativeVSCodeWorkbench.css";

type Presentation = "starting" | "ready" | "unavailable" | "failed";

function fileIntentError(cause: unknown, tr: Translate) {
  const message = cause instanceof Error ? cause.message : String(cause);
  // Electron includes the filesystem operation and full path in openFile
  // rejections. Keep local presentation errors separate from that transport.
  const detail = message.replace(/^(?:(?:[A-Za-z]*Error:\s*)?Error invoking remote method 'minicode:vscodeWorkbench:openFile':\s*)+(?:[A-Za-z]*Error:\s*)?/, "");
  if (detail === message) return message;
  if (/^(?:ENOENT|ENOTDIR):/.test(detail)) return tr("文件不存在或已移动");
  if (/^Code (?:file|workspace) is outside the trusted workspace\.$/.test(detail) || detail === "Cannot reveal a path outside the Code workspace.") {
    return tr("请求尝试访问当前工作区之外的路径，已被阻止。请切换到正确的工作区，或使用工作区内的路径。");
  }
  return tr("无法读取工作区文件，请重试。");
}

const snapshotFingerprint = async (snapshot: string) => Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(snapshot))),
  byte => byte.toString(16).padStart(2, "0")).join("");

async function reserveSourceDrafts(workspaceRoot: string, current: () => boolean) {
  const ownerId = draftWindowOwnerId(), requestOwner = workspaceRequestOwner();
  if (!workspaceRoot) return undefined;
  const workspace = editorWorkspaceKey(workspaceRoot);
  // This is the original legacy claim/load consumer. The complete database
  // snapshot, rather than a loading view tab or a selected field projection,
  // supplies both the immutable receipt and its exact body fingerprint.
  await restoreWorkspaceEditorDrafts(workspaceRoot);
  const receipts = await readEditorDraftMigrationReceipts(workspace, ownerId);
  if (!requestOwner?.session_id || !requestOwner.conversation_id || workspaceViewRoot() !== workspaceRoot
    || requestOwner.environment_id || requestOwner.path_uri || useAppStore.getState().pendingConversationSwitchId) {
    const pending = Object.values(receipts).some(receipt => receipt.state === "reserved" || receipt.state === "owned")
      || [...cachedEditorDrafts(workspace)?.values() ?? []].some(tab => typeof tab.content === "string" && typeof tab.original === "string" && tab.content !== tab.original);
    // An original backup associated with an unresolved receipt must never boot
    // before its original resource hold can be admitted by the actual owner.
    if (pending) throw new Error("The current editor draft owner is unavailable. Existing recovery records were preserved.");
    return undefined;
  }
  const snapshots = new Map<string, string>();
  const first = new Set<string>();
  const owned = () => current() && draftWindowOwnerId() === ownerId && workspaceViewRoot() === workspaceRoot
    && !useAppStore.getState().pendingConversationSwitchId
    && workspaceRequestOwner()?.session_id === requestOwner.session_id
    && workspaceRequestOwner()?.conversation_id === requestOwner.conversation_id;
  for (const [path, tab] of cachedEditorDrafts(workspace) ?? []) {
    if (!owned()) return undefined;
    if (receipts[path] || typeof tab.content !== "string" || typeof tab.original !== "string" || tab.content === tab.original && !tab.nativeDirty && !tab.encodingDirty) continue;
    const snapshot = JSON.stringify(tab), fingerprint = await snapshotFingerprint(snapshot);
    if (!owned()) return undefined;
    const result = await reserveEditorDraftMigration(workspace, path, snapshot, crypto.randomUUID(), fingerprint, ownerId);
    receipts[path] = result.receipt;
    if (result.newlyReserved && owned()) first.add(path);
  }
  if (!owned()) return undefined;
  const candidates = Object.values(receipts).map(receipt => {
    snapshots.set(receipt.path, JSON.stringify(receipt.originalSnapshot));
    return { path: receipt.path, legacyPath: receipt.path, attemptId: receipt.attemptId, fingerprint: receipt.fingerprint,
      allowFirstApply: first.has(receipt.path), receiptState: receipt.state };
  });
  return candidates.length ? { admission: { ownerId, requestOwner, candidates } satisfies VSCodeDraftMigrationAdmission, snapshots, first, owned } : undefined;
}

async function commitSourceDraftEvents(events: VSCodeDraftMigrationEvent[] | undefined,
  outcome?: (event: VSCodeDraftMigrationEvent, committed: boolean) => void) {
  const api = desktop()?.vscodeWorkbench, ownerId = draftWindowOwnerId();
  if (!api || !events?.length) return;
  for (const event of events) {
    if (event.windowKey !== ownerId) continue;
    try {
    const workspace = editorWorkspaceKey(event.workspaceRoot);
    const before = (await readEditorDraftMigrationReceipts(workspace, ownerId))[event.legacyPath];
    if (!before || before.attemptId !== event.attemptId || before.fingerprint !== event.fingerprint) continue;
    const committed = await updateEditorDraftMigrationReceipt(workspace, event.legacyPath, event.attemptId, event.fingerprint, event.state, ownerId);
    // A late owned observation can follow an already committed terminal ack.
    // Read that actual receipt; never downgrade it or remove its old snapshot.
    const ahead = !committed && event.state === "owned" && before.state !== "reserved" && before.state !== "owned";
    if (committed || ahead) {
      if (await api.ackMigrationEvents([event]) !== true) throw new Error("The original Code draft event was not acknowledged.");
      outcome?.(event, true);
    }
    } catch (cause) { outcome?.(event, false); throw cause; }
  }
}

async function applySourceDrafts(prepared: Awaited<ReturnType<typeof reserveSourceDrafts>>, scope: VSCodeDraftMigrationScope | undefined) {
  const api = desktop()?.vscodeWorkbench;
  if (!prepared || !scope || !api) return;
  let activeScope = scope;
  for (const candidate of scope.candidates) {
    if (!candidate.allowFirstApply || !prepared.first.has(candidate.legacyPath) || !prepared.owned()) continue;
    const snapshotJson = prepared.snapshots.get(candidate.legacyPath);
    if (!snapshotJson) continue;
    // The original writer can close or change a legacy row while the source
    // starts. Flush that writer and compare its complete current snapshot at
    // the last renderer boundary before delivering any old body.
    await flushEditorDrafts();
    if (!prepared.owned()) return;
    const cached = cachedEditorDrafts(editorWorkspaceKey(scope.workspaceRoot))?.get(candidate.legacyPath);
    const visibleTab = useAppStore.getState().editorTabs.find(tab => tab.path === candidate.legacyPath);
    if (!cached || JSON.stringify(cached) !== snapshotJson || visibleTab && JSON.stringify(visibleTab) !== snapshotJson) {
      prepared.first.delete(candidate.legacyPath);
      const revoked = await api.updateMigrationScope({ workspaceRoot: scope.workspaceRoot, migration: {
        ...prepared.admission, candidates: activeScope.candidates.map(item => ({ ...item, path: item.legacyPath,
          allowFirstApply: item.allowFirstApply && prepared.first.has(item.legacyPath) })),
      } });
      if (!revoked.migrationScope) throw new Error("The original Code draft cancellation was not acknowledged.");
      activeScope = revoked.migrationScope;
      await commitSourceDraftEvents(revoked.migrationEvents);
      continue;
    }
    // A failed IPC can already have consumed the main/source permission. This
    // renderer must never grant it again when revoking another candidate.
    prepared.first.delete(candidate.legacyPath);
    await api.restoreLegacyDraft({ workspaceRoot: activeScope.workspaceRoot, epoch: activeScope.epoch, path: candidate.path,
      attemptId: candidate.attemptId, fingerprint: candidate.fingerprint, snapshotJson,
      ownerId: prepared.admission.ownerId, requestOwner: prepared.admission.requestOwner });
    const state = await api.getState();
    await commitSourceDraftEvents(state.migrationEvents);
  }
}

/** Geometry and lifetime adapter for the original source workbench's native
 * WebContentsView. All IDE UI and services live in vendor/vscode; this renderer
 * never creates an editor, extension catalog, tool bar or extension host.
 * See NOTICE.source-vscode-workbench. */
export function NativeVSCodeWorkbench({ workspaceRoot, visible = true, occluded = false, chatInputEpoch, layoutBounds, onChromeChange, onShellAction }: {
  workspaceRoot: string; visible?: boolean; occluded?: boolean;
  chatInputEpoch?: { readonly current: number };
  layoutBounds?: (zoomFactor: number) => Bounds | undefined;
  onChromeChange?: (chrome: VSCodeWorkbenchChrome | null) => void;
  onShellAction?: (action: VSCodeWorkbenchShellAction) => void;
}) {
  const shellCallbacks = useRef({ onChromeChange, onShellAction });
  shellCallbacks.current = { onChromeChange, onShellAction };
  const { t: tr, locale } = useI18n();
  const region = useRef<HTMLDivElement>(null);
  const [revision, setRevision] = useState(0);
  const [retry, setRetry] = useState(0);
  const [presentation, setPresentation] = useState<Presentation>("starting");
  const [error, setError] = useState("");
  const errorOrigin = useRef<"other" | "file-open" | "lifecycle" | "state-read" | "event" | null>(null);
  const rejectedFile = useRef<{ request: EditorOpenRequest; owned: () => boolean } | null>(null);
  const restoringFileView = useRef(false);
  const [serverPid, setServerPid] = useState<number | null>(null);
  const [occlusionSnapshot, setOcclusionSnapshot] = useState<VSCodeWorkbenchState["occlusionSnapshot"]>();
  const sourcePresentation = useRef<{ id: string; serverPid: number } | null>(null);
  const chromeEventEpoch = useRef(0);
  const requests = useAppStore(state => state.editorOpenRequests);
  const reveals = useAppStore(state => state.fileTreeRevealRequests);
  const conversationId = useAppStore(state => state.conversationId);
  const requestSessionId = useAppStore(() => workspaceSessionId());
  const activeDraftId = useAppStore(state => state.activeConversationDraftId);
  // The menu publishes an empty window's draft owner only after connection.
  // A restored workbench can already be visible with the same draft/session
  // IDs. Refresh show() and retire pending claims when that owner changes.
  const folderDraftId = useAppStore(state => workspaceRoot === "" && state.isConnected && state.conversationId === null
    ? state.activeConversationDraftId : null);
  const pendingConversationSwitchId = useAppStore(state => state.pendingConversationSwitchId);
  const composerDraftsReady = useAppStore(state => state.composerDraftsReady);
  const editorTabs = useAppStore(state => state.editorTabs);
  const opening = useRef(new Set<EditorOpenRequest | FileTreeRevealRequest>());
  const requestOrigins = useRef(new WeakMap<EditorOpenRequest | FileTreeRevealRequest, { root: string; chatEpoch?: number }>());
  const ownerEpoch = useRef(0);
  const mounted = useRef(true);
  const [queueRevision, setQueueRevision] = useState(0);
  const folderRequest = useRef<string | null>(null);
  const failureVisible = presentation === "failed";
  const occludedRef = useRef(occluded);
  const occlusionEpoch = useRef(0);
  const resizeSource = useRef<{ schedule: () => void; apply: () => Promise<VSCodeWorkbenchState | undefined> } | null>(null);
  const sourceLayout = useRef(layoutBounds);
  sourceLayout.current = layoutBounds;

  useLayoutEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  useLayoutEffect(() => { ownerEpoch.current += 1; }, [workspaceRoot, visible, occluded, conversationId, activeDraftId, requestSessionId, pendingConversationSwitchId, composerDraftsReady, serverPid]);
  // A renderer dialog temporarily covers the native view without retiring its
  // task or pending folder request. The existing zero-area geometry consumer
  // hides that view while retaining its original session and admission scope.
  useLayoutEffect(() => {
    // A live WebContentsView would also cover the renderer's own Retry
    // button and mode switcher. Yield bounds without abandoning the source.
    occludedRef.current = occluded || failureVisible;
    occlusionEpoch.current += 1;
    setOcclusionSnapshot(undefined);
    if (failureVisible) shellCallbacks.current.onChromeChange?.(null);
    resizeSource.current?.schedule();
  }, [occluded, failureVisible]);
  // Width/chrome changes resize the retained presentation. They must not
  // restart show(), its draft admission, or its original extension host.
  useLayoutEffect(() => { resizeSource.current?.schedule(); }, [layoutBounds]);
  useLayoutEffect(() => {
    // The host can only observe focus changes after openFile reaches it.
    // Remember earlier chat interactions while requests wait for layout or another file.
    for (const request of [...requests, ...reveals]) {
      if (!requestOrigins.current.has(request)) requestOrigins.current.set(request, { root: workspaceRoot, chatEpoch: chatInputEpoch?.current });
    }
  }, [requests, reveals, workspaceRoot, chatInputEpoch]);

  useLayoutEffect(() => subscribeRuntimeUpdates(() => setRevision(value => value + 1)), []);

  useEffect(() => {
    const api = desktop()?.vscodeWorkbench;
    if (!visible || presentation !== "ready" || !api?.onChromeChange) return;
    let cancelled = false;
    const unsubscribe = api.onChromeChange(update => {
      const current = useAppStore.getState(), source = sourcePresentation.current;
      if (!cancelled && !current.pendingConversationSwitchId && current.composerDraftsReady && current.appMode === "code"
        && current.conversationId === conversationId && current.activeConversationDraftId === activeDraftId
        && workspaceSessionId() === requestSessionId && workspaceViewRoot() === workspaceRoot
        && current.workingDirectory === workspaceRoot && update.workspaceRoot === workspaceRoot
        && source && update.presentationId === source.id && update.serverPid === source.serverPid) {
        chromeEventEpoch.current += 1;
        shellCallbacks.current.onChromeChange?.(update.chrome);
      }
    });
    return () => { cancelled = true; unsubscribe(); };
  }, [visible, presentation, workspaceRoot, serverPid, conversationId, activeDraftId, requestSessionId]);

  useEffect(() => {
    const api = desktop()?.vscodeWorkbench;
    if (!api?.onWorkspaceFolderRequest || !visible || presentation !== "ready") return;
    let cancelled = false;
    const owned = (request: VSCodeWorkspaceFolderRequest) => {
      const state = useAppStore.getState(), owner = workspaceRequestOwner();
      const currentOwner = request.requestOwner
        ? !request.draftOwner && request.requestOwner.session_id === owner?.session_id
          && request.requestOwner.conversation_id === owner?.conversation_id && !owner?.environment_id && !owner?.path_uri
        : request.draftOwner && state.isConnected && requestSessionId !== "" && state.conversationId === null && Boolean(folderDraftId)
          && state.activeConversationDraftId === folderDraftId && request.draftOwner.draft_id === folderDraftId
          && request.draftOwner.session_id === workspaceSessionId();
      return !cancelled && state.appMode === "code" && state.composerDraftsReady && !state.pendingConversationSwitchId
        && workspaceSessionId() === requestSessionId
        && state.conversationId === conversationId && state.workingDirectory === workspaceRoot && workspaceViewRoot() === workspaceRoot
        && request.windowKey === draftWindowOwnerId() && request.sourceWorkspaceRoot === workspaceRoot && request.serverPid === serverPid
        && Boolean(currentOwner);
    };
    const unsubscribe = api.onWorkspaceFolderRequest(request => {
      if (!owned(request)) {
        void api.finishWorkspaceFolderRequest(request.requestId).catch(() => {});
        return;
      }
      if (folderRequest.current) {
        if (folderRequest.current !== request.requestId) void api.finishWorkspaceFolderRequest(request.requestId).catch(() => {});
        return;
      }
      folderRequest.current = request.requestId;
      void (async () => {
        try {
          if (request.kind === "empty") {
            // Finish the old writer before the main/source claim checks the
            // original shutdown veto. No empty workspace.set or conversation
            // is created, and that original source record remains retained.
            await flushEditorDrafts();
            if (!owned(request)) return;
            const admitted = await api.claimWorkspaceFolderRequest(request.requestId);
            if (!admitted || admitted.kind !== "empty" || admitted.workspaceRoot !== "" || !owned(admitted)) return;
            activateEmptyWorkspace(() => owned(admitted));
            return;
          }
          const admitted = await api.claimWorkspaceFolderRequest(request.requestId);
          if (!admitted || admitted.kind === "empty" || !admitted.workspaceRoot || !owned(admitted)) return;
          await flushEditorDrafts();
          if (!owned(admitted)) return;
          // Reuse the only workspace.set/trust/conversation.switched consumer.
          // The source view remains alive until that real owner presents its
          // next workspace; cancellation keeps its original edits and history.
          await activateWorkspaceFolder(admitted.workspaceRoot, "code", undefined, false, () => owned(admitted),
            { requestId: admitted.requestId });
        } finally {
          try { await api.finishWorkspaceFolderRequest(request.requestId); }
          finally { if (folderRequest.current === request.requestId) folderRequest.current = null; }
        }
      })().catch(cause => {
        if (!owned(request)) return;
        errorOrigin.current = "other";
        setError(cause instanceof Error ? cause.message : String(cause));
        setPresentation("failed");
      });
    });
    return () => { cancelled = true; unsubscribe(); };
  }, [workspaceRoot, visible, presentation, serverPid, conversationId, activeDraftId, folderDraftId, requestSessionId, pendingConversationSwitchId, composerDraftsReady]);

  useLayoutEffect(() => {
    const api = desktop()?.vscodeWorkbench;
    let cancelled = false;
    let unsubscribeActions: (() => void) | undefined;
    let frame = 0;
    let timer: ReturnType<typeof setInterval> | undefined;
    let zoom = 1;
    const node = region.current!;
    setOcclusionSnapshot(undefined);
    sourcePresentation.current = null;
    const workspaceOwner = workspaceRoot || useAppStore.getState().workingDirectory;
    const owned = () => {
      const current = useAppStore.getState();
      return !cancelled && visible && current.appMode === "code" && current.composerDraftsReady
        && !current.pendingConversationSwitchId && current.workingDirectory === workspaceOwner
        && current.conversationId === conversationId && current.activeConversationDraftId === activeDraftId
        && workspaceSessionId() === requestSessionId;
    };
    const measure = (): Bounds => {
      // Electron child-view bounds use DIP. Renderer CSS coordinates include
      // page zoom; devicePixelRatio must not be applied a second time.
      const shared = sourceLayout.current?.(zoom);
      if (shared) return shared;
      const rect = node.getBoundingClientRect();
      const x = Math.round(rect.left * zoom), y = Math.round(rect.top * zoom);
      return { x, y, width: Math.round(rect.right * zoom) - x, height: Math.round(rect.bottom * zoom) - y };
    };
    let starting = true;
    const bounds = (): Bounds => {
      const measured = measure();
      if (!occludedRef.current) return measured;
      // Preserve the real viewport for LayoutStateModel while keeping the
      // native view hidden under the renderer's menu or dialog.
      const hidden = { x: measured.x, y: measured.y, width: 0, height: 0 };
      return starting ? { ...hidden, startupBounds: measured.startupBounds ?? measured } : hidden;
    };
    const failed = (cause: unknown, origin: typeof errorOrigin.current = "other") => {
      if (cancelled) return;
      // A retained file/body/geometry failure has no automatic lifecycle
      // recovery. A later source read must not replace its owner or message.
      if ((errorOrigin.current === "other" || errorOrigin.current === "file-open") && origin !== "other") return;
      errorOrigin.current = origin;
      setOcclusionSnapshot(undefined);
      setPresentation("failed");
      setError(cause instanceof Error ? cause.message : String(cause));
    };
    const applyResize = async (waitForSourcePage = false) => {
      if (!owned() || !api) return;
      cancelAnimationFrame(frame);
      const epoch = occlusionEpoch.current, source = sourcePresentation.current;
      const chromeEpoch = chromeEventEpoch.current;
      const occlusionId = `${source?.id ?? ""}:${epoch}`;
      const result = await api.resize({ ...bounds(), ...(source ? { presentation: { id: source.id, epoch,
        ...(waitForSourcePage ? { waitForSourcePage: true } : {}) } } : {}),
        ...(occludedRef.current && source && !errorOrigin.current ? { occlusion: {
          workspaceRoot, serverPid: source.serverPid, presentationId: source.id, occlusionId, epoch,
        } } : {}) });
      const snapshot = result?.occlusionSnapshot;
      if (restoringFileView.current && owned() && !occludedRef.current && !errorOrigin.current
        && epoch === occlusionEpoch.current && source === sourcePresentation.current) {
        restoringFileView.current = false;
        if (result?.status === "ready" && result.visible && result.workspaceRoot === workspaceRoot
          && source && result.presentationId === source.id && result.serverPid === source.serverPid
          && chromeEpoch === chromeEventEpoch.current) shellCallbacks.current.onChromeChange?.(result.chrome ?? null);
      }
      if (owned() && occludedRef.current && epoch === occlusionEpoch.current && source === sourcePresentation.current
        && snapshot?.presentationId === source?.id && snapshot?.occlusionId === occlusionId
        && snapshot?.workspaceRoot === workspaceRoot && snapshot.serverPid === source?.serverPid) {
        setOcclusionSnapshot(snapshot);
      }
      return result;
    };
    const resize = () => {
      if (cancelled || !visible || !composerDraftsReady || pendingConversationSwitchId || !api) return;
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => { void applyResize().catch(failed); });
    };
    const sourceGeometry = { schedule: resize, apply: () => applyResize(true) };
    resizeSource.current = sourceGeometry;
    const observer = new ResizeObserver(resize);
    observer.observe(node);
    window.addEventListener("resize", resize);
    const controls = desktop()?.windowControls;
    const unsubscribeWindow = controls?.onStateChanged(state => {
      zoom = Number.isFinite(state.zoomFactor) && state.zoomFactor > 0 ? state.zoomFactor : 1;
      resize();
    });
    const adoptSourcePresentation = (state: VSCodeWorkbenchState, restoreGeometry = false) => {
      if (!owned() || state.status !== "ready" || state.workspaceRoot !== workspaceRoot
        || typeof state.presentationId !== "string" || !state.presentationId
        || typeof state.serverPid !== "number" || !Number.isSafeInteger(state.serverPid) || state.serverPid <= 0) return;
      const previous = sourcePresentation.current;
      if (previous?.id === state.presentationId && previous.serverPid === state.serverPid) return;
      // A parent close veto can reopen the original profile without another
      // renderer show(). Its replacement presentation owns all later geometry
      // and capture requests, even when it reuses the same server process.
      sourcePresentation.current = { id: state.presentationId, serverPid: state.serverPid };
      ownerEpoch.current += 1;
      occlusionEpoch.current += 1;
      setOcclusionSnapshot(undefined);
      if (restoreGeometry) resize();
    };
    setError("");
    errorOrigin.current = null;
    rejectedFile.current = null;
    restoringFileView.current = false;
    if (!visible || !composerDraftsReady || pendingConversationSwitchId) {
      setPresentation("starting");
      void api?.hide().catch(failed);
    } else if (!runtime()?.vscodeWorkbench?.available || !api) {
      setPresentation("unavailable");
      void api?.hide().catch(failed);
    } else {
      setPresentation("starting");
      void (async () => {
        const state = await controls?.getState();
        if (cancelled || !useAppStore.getState().composerDraftsReady || useAppStore.getState().appMode !== "code"
          || useAppStore.getState().pendingConversationSwitchId) return;
        zoom = state && Number.isFinite(state.zoomFactor) && state.zoomFactor > 0 ? state.zoomFactor : 1;
        const owner = useAppStore.getState();
        if (owner.workingDirectory === workspaceRoot && owner.editorTabs.length) {
          persistEditorTabs(owner.editorTabs, workspaceRoot, owner);
        }
        try { await flushEditorDrafts(); }
        catch { throw new Error(locale === "en-US" ? "Unable to preserve the current editor drafts." : "无法保全当前编辑器草稿。"); }
        if (cancelled) return;
        const prepared = await reserveSourceDrafts(workspaceRoot, () => !cancelled && useAppStore.getState().workingDirectory === workspaceRoot
          && useAppStore.getState().conversationId === conversationId && useAppStore.getState().composerDraftsReady
          && useAppStore.getState().appMode === "code" && !useAppStore.getState().pendingConversationSwitchId);
        if (cancelled || workspaceRoot && useAppStore.getState().workingDirectory !== workspaceRoot || useAppStore.getState().conversationId !== conversationId
          || useAppStore.getState().activeConversationDraftId !== activeDraftId
          || useAppStore.getState().pendingConversationSwitchId
          || !useAppStore.getState().composerDraftsReady || useAppStore.getState().appMode !== "code"
          || workspaceSessionId() !== requestSessionId) return;
        // URL admission contains metadata only. Body delivery uses the existing
        // main host -> web.factory -> original CommandsRegistry service path.
        // Native titlebar actions can arrive before show() resolves. Keep
        // them local to this admission until its source and drafts are ready.
        let pendingActions: VSCodeWorkbenchShellAction[] | undefined = [];
        const receiveAction = (action: VSCodeWorkbenchShellAction) => {
          if (!owned() || errorOrigin.current || action.workspaceRoot !== workspaceRoot
            || useAppStore.getState().workingDirectory !== workspaceRoot) return;
          if (pendingActions) { pendingActions.push(action); return; }
          const source = sourcePresentation.current;
          if (source && action.presentationId === source.id && action.serverPid === source.serverPid) {
            shellCallbacks.current.onShellAction?.(action);
          }
        };
        unsubscribeActions = api.onShellAction?.(receiveAction);
        const result = await api.show({ workspaceRoot, bounds: bounds(), ...(prepared ? { migration: prepared.admission } : {}) });
        starting = false;
        if (!owned()) return;
        adoptSourcePresentation(result);
        shellCallbacks.current.onChromeChange?.(result.chrome ?? null);
        setServerPid(result.serverPid);
        const notVisible = () => new Error(locale === "en-US" ? "The VS Code workbench did not become visible." : "VS Code 工作台未能显示。");
        if (result.status !== "ready") throw notVisible();
        if (!result.visible && !occludedRef.current) {
          // A zero-area show can reply before the restoring resize's rAF runs.
          // Await the actual geometry consumer, repeating only if occlusion
          // changed during that IPC, instead of rejecting the earlier snapshot.
          let observedEpoch: number, current;
          do {
            observedEpoch = occlusionEpoch.current;
            current = await applyResize();
            if (cancelled) return;
          } while (observedEpoch !== occlusionEpoch.current);
          if (!current || current.status !== "ready" || !current.visible && !occludedRef.current
            || current.workspaceRoot !== result.workspaceRoot || current.serverPid !== result.serverPid) throw notVisible();
        }
        await applySourceDrafts(prepared, result.migrationScope);
        if (!owned()) return;
        setPresentation("ready");
        const queued = pendingActions;
        pendingActions = undefined;
        for (const action of queued) receiveAction(action);
        if (!owned()) return;
        let lifecycleUnavailable = false, stateReadFailed = false;
        const failedCommitEvents = new Set<string>();
        const eventKey = (event: VSCodeDraftMigrationEvent) => JSON.stringify(event);
        let sourcePid = result.serverPid;
        let polling = false;
        timer = setInterval(() => {
          if (polling) return;
          polling = true;
          const observedChromeEpoch = chromeEventEpoch.current;
          void (async () => {
            let current;
            try { current = await api.getState(); }
            catch (cause) { if (owned()) { stateReadFailed = true; failed(cause, "state-read"); } return; }
            if (!owned()) return;
            const observed = current;
            let eventRecovered = false;
            try {
              await commitSourceDraftEvents(current.migrationEvents, (event, committed) => {
                if (committed) eventRecovered = failedCommitEvents.delete(eventKey(event)) || eventRecovered;
                else failedCommitEvents.add(eventKey(event));
              });
            } catch (cause) { if (owned()) failed(cause, "event"); return; }
            if (!owned()) return;
            if (failedCommitEvents.size) return;
            if (observed.migrationEvents?.length) {
              try { current = await api.getState(); }
              catch (cause) { if (owned()) { stateReadFailed = true; failed(cause, "state-read"); } return; }
              if (!owned()) return;
            }
            adoptSourcePresentation(current, true);
            // A live theme event can arrive while this fallback read or draft
            // commit is pending. That older read must not repaint newer UI.
            const source = sourcePresentation.current;
            const chromeCurrent = observedChromeEpoch === chromeEventEpoch.current && current.workspaceRoot === workspaceRoot
              && (current.status !== "ready" || source && current.presentationId === source.id
                && current.serverPid === source.serverPid);
            const deliverShellActions = (state: VSCodeWorkbenchState) => {
              const source = sourcePresentation.current;
              if (state.status !== "ready" || !state.visible || state.workspaceRoot !== workspaceRoot
                || !source || state.presentationId !== source.id || state.serverPid !== source.serverPid) return;
              for (const action of state.shellActions ?? []) {
                if (owned() && action.workspaceRoot === workspaceRoot && action.serverPid === source.serverPid
                  && action.presentationId === source.id) shellCallbacks.current.onShellAction?.(action);
              }
            };
            deliverShellActions(observed);
            if (current !== observed) deliverShellActions(current);
            if (!owned()) return;
            const ready = current.status === "ready" && (current.visible || occludedRef.current) && current.workspaceRoot === workspaceRoot;
            if (current.status === "starting") {
              lifecycleUnavailable = true;
              if (!errorOrigin.current || errorOrigin.current === "lifecycle") setPresentation("starting");
            } else if (current.status === "failed" || current.status === "closed") {
              lifecycleUnavailable = true;
              if (!errorOrigin.current || errorOrigin.current === "lifecycle") {
                failed(new Error(locale === "en-US" ? "The VS Code workbench stopped." : "VS Code 工作台已停止。"), "lifecycle");
              }
            } else if ((lifecycleUnavailable && (!errorOrigin.current || errorOrigin.current === "lifecycle")
              || stateReadFailed && current.serverPid !== sourcePid && errorOrigin.current === "state-read"
              || eventRecovered && !stateReadFailed && errorOrigin.current === "event")
              && ready) {
              lifecycleUnavailable = false;
              stateReadFailed = false;
              sourcePid = current.serverPid;
              setServerPid(current.serverPid);
              setError("");
              errorOrigin.current = null;
              setPresentation("ready");
            }
            if (chromeCurrent && !errorOrigin.current) shellCallbacks.current.onChromeChange?.(current.chrome ?? null);
            if (ready) { sourcePid = current.serverPid; setServerPid(current.serverPid); }
          })().finally(() => { polling = false; });
        }, 2000);
      })().catch(failed);
    }
    return () => {
      cancelled = true;
      sourcePresentation.current = null;
      if (resizeSource.current === sourceGeometry) resizeSource.current = null;
      cancelAnimationFrame(frame);
      if (timer) clearInterval(timer);
      observer.disconnect();
      window.removeEventListener("resize", resize);
      unsubscribeWindow?.();
      unsubscribeActions?.();
      // hide preserves the source editor/session/extension-host processes.
      // The main-process owner alone disposes them when its window closes.
      void api?.hide().catch(() => {});
    };
  }, [workspaceRoot, visible, revision, retry, locale, conversationId, activeDraftId, folderDraftId, requestSessionId, pendingConversationSwitchId, composerDraftsReady]);

  useEffect(() => {
    const api = desktop()?.vscodeWorkbench;
    if (!api || !visible || presentation !== "ready") return;
    let cancelled = false;
    void (async () => {
      const prepared = await reserveSourceDrafts(workspaceRoot, () => !cancelled && useAppStore.getState().workingDirectory === workspaceRoot
        && useAppStore.getState().conversationId === conversationId && !useAppStore.getState().pendingConversationSwitchId);
      if (!prepared?.first.size || cancelled) return;
      // New candidates enter the same retained source session. This transport
      // does not touch the independently owned original open-file queue below.
      const state = await api.updateMigrationScope({ workspaceRoot, migration: prepared.admission });
      await applySourceDrafts(prepared, state.migrationScope);
    })().catch(cause => { if (!cancelled) { errorOrigin.current = "other"; setError(cause instanceof Error ? cause.message : String(cause)); setPresentation("failed"); } });
    return () => { cancelled = true; };
  }, [editorTabs, presentation, workspaceRoot, conversationId, visible, requestSessionId, pendingConversationSwitchId]);

  useEffect(() => {
    const api = desktop()?.vscodeWorkbench;
    if (!visible || occluded || !composerDraftsReady || pendingConversationSwitchId || presentation !== "ready" || !api || opening.current.size) return;
    const epoch = ownerEpoch.current;
    const owned = (request: EditorOpenRequest | FileTreeRevealRequest) => {
      const current = useAppStore.getState();
      if (current.appMode !== "code" || !current.composerDraftsReady || current.pendingConversationSwitchId
        || current.workingDirectory !== workspaceRoot || current.conversationId !== conversationId
        || current.activeConversationDraftId !== activeDraftId || workspaceSessionId() !== requestSessionId) return false;
      // The original frame may have unmounted before this request was ever
      // observed. Only an adopted draft can hand it to a new conversation.
      const task = request.task;
      if (task && task.conversationId !== null) {
        if (task.conversationId !== conversationId) return false;
      } else if (task && conversationId !== null) {
        const draft = task.draftId && current.conversationDrafts[task.draftId];
        if (!draft || !draft.adopted || draft.conversationId !== conversationId) return false;
      } else if (task && task.draftId !== activeDraftId) return false;
      if ("kind" in request) return workspaceRootsEqual(request.workspaceRoot, workspaceRoot) && current.fileTreeRevealRequests.includes(request);
      if (requestOrigins.current.get(request)?.root !== workspaceRoot || !current.editorOpenRequests.includes(request)) return false;
      if (!request.workspaceOwner) return true;
      const runtimeOwner = workspaceRequestOwner();
      const declaredRoot = (request.workspaceOwner as typeof request.workspaceOwner & { workspace_root?: string }).workspace_root;
      return request.workspaceOwner.conversation_id === current.conversationId
        && request.workspaceOwner.session_id === runtimeOwner?.session_id
        && workspaceViewRoot() === workspaceRoot && (declaredRoot === undefined || declaredRoot === workspaceRoot);
    };
    // Match FileTree's stale workspace handling. Serialize selection with
    // editor opens so the editor's auto-reveal cannot race the requested row.
    for (const reveal of reveals) {
      if (!workspaceRootsEqual(reveal.workspaceRoot, workspaceRoot)) useAppStore.getState().consumeFileTreeRevealRequest(reveal.id);
    }
    const request = requests.find(owned) ?? reveals.find(owned);
    if (!request) return;
    opening.current.add(request);
    const currentOwner = () => mounted.current && ownerEpoch.current === epoch && owned(request);
    const reportFailure = (cause: unknown, failedOpen?: EditorOpenRequest) => {
      if (!currentOwner() || errorOrigin.current) return;
      rejectedFile.current = failedOpen ? { request: failedOpen, owned: () => owned(failedOpen) } : null;
      errorOrigin.current = failedOpen ? "file-open" : "other";
      setError(fileIntentError(cause, tr));
      setPresentation("failed");
    };
    void (async () => {
      // A ready source can still have zero native bounds while a dialog's
      // restoring rAF is pending. Use the same geometry consumer as that rAF
      // and await its main-process state before the original file command.
      const current = await resizeSource.current?.apply();
      if (!currentOwner()) return;
      if (!current || current.status !== "ready" || !current.visible || current.workspaceRoot !== workspaceRoot || current.serverPid !== serverPid) {
        throw new Error("The Code file intent no longer belongs to the visible workspace.");
      }
      const newerChatInput = requestOrigins.current.get(request)?.chatEpoch !== chatInputEpoch?.current;
      if ("kind" in request) {
        try { await api.openFile({ workspaceRoot, path: request.path, revealInExplorer: true, ...(newerChatInput && { preserveFocus: true }) }); }
        catch (cause) {
          // A missing link must not stall subsequent file opens or hide a dirty editor.
          if (currentOwner()) pushToast(fileIntentError(cause, tr), "error");
        }
        if (currentOwner()) useAppStore.getState().consumeFileTreeRevealRequest(request.id);
        return;
      }
      // Another task can replace and then clear the window's active request
      // while this one is waiting. Only the last open for this task gets focus.
      const state = useAppStore.getState();
      const activeId = request.task || request.workspaceOwner
        ? state.editorOpenRequests.filter(owned).at(-1)?.id : state.activeEditorOpenRequestId;
      try {
        await api.openFile({ workspaceRoot, path: request.path, line: request.line, column: request.column,
          endLine: request.endLine, endColumn: request.endColumn, preview: request.preview,
          preserveFocus: newerChatInput || (request.preserveFocus ?? (activeId !== request.id)) });
      } catch (cause) {
        reportFailure(cause, request);
        return;
      }
      if (currentOwner()) useAppStore.getState().consumeEditorOpenRequest(request.id);
    })().catch(cause => reportFailure(cause)).finally(() => {
      opening.current.delete(request);
      if (mounted.current) setQueueRevision(value => value + 1);
    });
  }, [requests, reveals, chatInputEpoch, conversationId, activeDraftId, workspaceRoot, visible, occluded, presentation, serverPid, requestSessionId, pendingConversationSwitchId, composerDraftsReady, queueRevision]);

  // VS Code EditorPanes.doShowErrorDialog → EditorGroupView.doOpenEditor:
  // cancelling abandons only the rejected input. Preflight failures occur
  // before _workbench.open, so preserve the live editor and its undo stack.
  const failedOpen = failureVisible && errorOrigin.current === "file-open" ? rejectedFile.current : null;
  const cancelFileOpen = () => {
    if (!failedOpen || !visible || occluded || !mounted.current || errorOrigin.current !== "file-open"
      || rejectedFile.current !== failedOpen || !failedOpen.owned()) return;
    rejectedFile.current = null;
    errorOrigin.current = null;
    restoringFileView.current = true;
    useAppStore.getState().consumeEditorOpenRequest(failedOpen.request.id);
    setError("");
    setPresentation("ready");
  };
  const english = locale === "en-US";
  return <div ref={region} className="mc-native-vscode-workbench" data-source-workbench="vscode"
    data-source-status={presentation} data-server-pid={serverPid ?? undefined} aria-label={english ? "VS Code workbench" : "VS Code 工作台"}>
    {visible && occluded && occlusionSnapshot && occlusionSnapshot.presentationId === sourcePresentation.current?.id
      && <img className="mc-native-vscode-occluded-snapshot" src={occlusionSnapshot.dataUrl} alt="" aria-hidden="true" />}
    {visible && presentation !== "ready" && <div className="mc-native-vscode-status" role={presentation === "failed" ? "alert" : "status"}>
      <p>{presentation === "unavailable" ? (english ? "The complete VS Code workbench is not available." : "完整 VS Code 工作台尚未准备就绪。")
        : presentation === "starting" ? (english ? "Switching to Code mode…" : "正在切换到 Code 模式…")
          : error}</p>
      {(presentation === "failed" || presentation === "unavailable") && <div className="mc-native-vscode-status-actions"
        onKeyDown={event => {
          if (!failedOpen || event.defaultPrevented || event.key !== "Escape" || isImeComposingEvent(event)) return;
          event.preventDefault();
          event.stopPropagation();
          cancelFileOpen();
        }}>
        <button type="button" className="btn-ghost" onClick={() => setRetry(value => value + 1)}>{tr("重试")}</button>
        {failedOpen && <button type="button" className="btn-ghost" onClick={cancelFileOpen}>{tr("取消")}</button>}
      </div>}
    </div>}
  </div>;
}
