import { lazy, Suspense, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { create } from "zustand";
import { Minimize2, RotateCw } from "../../lib/icons";
import { pushToast } from "../../overlays/ToastContainer";
import { formatSourceMessage, getAppLocale, useI18n } from "../../i18n";
import { useAppStore } from "../../stores";
import type { McpAppReceipt } from "../../protocol/mcp-app-types";
import { sendChatMessage } from "../send-chat-message";
import { McpFileViewerApproval, McpFileViewerStatus, type ViewerApproval } from "./McpFileViewerStatus";
import { moveAppContainer } from "./app-container";
import { ProcessDetailReadingContext, TranscriptConversationReadingContext, TranscriptReadingContext } from "../transcript-reading-state";

const LazyMcpAppRenderer = lazy(() => import("./McpAppRenderer").then(module => ({ default: module.McpAppRenderer })));

interface AppSurface {
  app: McpAppReceipt;
  file?: FileViewerTab;
  conversationId: string;
  scopeId: string | null;
  readOnly: boolean;
  inlineTarget: HTMLElement | null;
  panelTarget: HTMLElement | null;
  panelOpen: boolean;
  reloadNonce?: number;
  loading?: boolean;
  error?: string;
  closed?: boolean;
  fallback?: ReactNode;
}

interface FileViewerTab {
  id: string;
  key: string;
  name: string;
}

/** Only a successful settings request can add to entries or start an app. */
interface FileViewerRequest extends FileViewerTab {
  approval?: ViewerApproval;
  scopeId: string | null;
  title: string;
  loading: boolean;
  isCurrent: () => boolean;
  retry: () => void;
  discard: () => void;
}

export const useMcpAppSurfaces = create<{ entries: AppSurface[]; fileRequests: FileViewerRequest[] }>(
  () => ({ entries: [], fileRequests: [] }),
);

export function useMcpAppPanels() {
  const scopeId = useAppStore(state => state.conversationId);
  const entries = useMcpAppSurfaces(state => state.entries);
  const requests = useMcpAppSurfaces(state => state.fileRequests);
  return useMemo(() => [
    ...entries.filter(entry => entry.scopeId === scopeId && entry.panelOpen).map(({ app, file }) => ({
      id: app.id, title: file?.name ?? app.title, previousId: file?.id,
    })),
    ...requests.filter(request => request.scopeId === scopeId).map(request => ({
      id: request.id, title: request.name, previousId: undefined,
    })),
  ], [entries, requests, scopeId]);
}

// Dca0.W opens the file tab before HBR1.g starts the viewer. Keep the request
// local to that tab until the host admits it. A retry repeats authorization.
export async function openMcpFileViewer(file: FileViewerTab, title: string, conversationId: string,
  isCurrent: () => boolean, load: () => Promise<McpAppReceipt>,
  prompt?: Omit<ViewerApproval, "choose"> & { fallback: () => boolean; save: (builtIn: boolean) => Promise<unknown> }) {
  if (!isCurrent()) return;
  const { conversationId: scopeId, rightStackTab, rightPanelOpen, rightStackTabLocked, compactPanel } = useAppStore.getState();
  const { entries, fileRequests } = useMcpAppSurfaces.getState();
  // A receipt without a mounted frame cannot stand in for a new open.
  const existing = entries.find(entry => entry.panelOpen && entry.panelTarget && entry.scopeId === scopeId && entry.file?.key === file.key);
  if (existing) return openMcpAppPanel(existing.app.id);
  const pending = fileRequests.find(request => request.scopeId === scopeId && request.key === file.key && request.isCurrent());
  if (pending) return useAppStore.getState().setRightStackTab(mcpAppTabId(pending.id));

  const tab = mcpAppTabId(file.id);
  const current = () => useMcpAppSurfaces.getState().fileRequests.find(request => request.id === file.id);
  const discard = () => {
    closeMcpAppPanel(file.id);
    if (useAppStore.getState().rightStackTab === tab) {
      useAppStore.setState({ rightStackTab, rightPanelOpen, rightStackTabLocked, compactPanel });
    }
  };
  const setLoading = (loading: boolean) => useMcpAppSurfaces.setState(state => ({
    fileRequests: state.fileRequests.map(request => request.id === file.id ? { ...request, loading, approval: undefined } : request),
  }));
  async function run(retry: boolean) {
    const request = current();
    if (!request || request.approval || (retry && request.loading)) return;
    if (!isCurrent()) return discard();
    if (retry) setLoading(true);
    let app: McpAppReceipt;
    try {
      app = await load();
    } catch (error) {
      if (!current()) return;
      if (!isCurrent()) return discard();
      setLoading(false);
      // Preserve plain viewer notices via the caller's existing toast. Electron
      // envelopes and structured API errors can contain internal paths and IPC.
      if (!prompt && !retry && error instanceof Error && !("code" in error)
        && !/Error invoking remote method|^\s*(?:Error:\s*)?\{/.test(error.message)) throw error;
      return;
    }
    if (!current()) return;
    if (!isCurrent()) return discard();
    mountAndOpenMcpAppPanel(app, conversationId, file);
  }
  // a281.L/C: approval belongs to this tab. Never admit a frame or send
  // a host_resource for an unanswered, dismissed or stale request.
  const choose: ViewerApproval["choose"] = choice => {
    if (!prompt || !current()?.approval) return;
    if (!isCurrent()) return discard();
    const builtIn = choice === "default";
    if (builtIn) {
      if (!prompt.fallback()) return;
      closeMcpAppPanel(file.id);
    } else {
      setLoading(true);
      void run(false);
    }
    if (choice !== "once") void prompt.save(builtIn).catch(() => {
      pushToast(formatSourceMessage(getAppLocale(), { id: "fileViewer.preferenceFailed" }), "error");
    });
  };
  useMcpAppSurfaces.setState(state => ({ fileRequests: [...state.fileRequests, {
    ...file, scopeId, title, approval: prompt && { ...prompt, choose }, loading: !prompt, isCurrent, discard, retry: () => { void run(true); },
  }] }));
  useAppStore.getState().setRightStackTab(tab);
  if (!prompt) await run(false);
}

const controls = new Map<string, { wrapper: HTMLDivElement; parking: HTMLDivElement }>();
export const mcpAppTabId = (id: string): `mcp-app:${string}` => `mcp-app:${id}`;

export function reloadMcpAppSurface(id: string) {
  useMcpAppSurfaces.setState(state => ({
    entries: state.entries.map(entry => entry.app.id === id
      ? { ...entry, reloadNonce: (entry.reloadNonce ?? 0) + 1, error: undefined, closed: false }
      : entry),
  }));
}

function returnFrameToInline(id: string) {
  const control = controls.get(id);
  if (!control) return;
  const host = document.querySelector<HTMLElement>(`[data-mcp-app-id="${id}"]`);
  const inline = control.wrapper.querySelector<HTMLElement>(".mc-mcp-app-inline");
  if (host && inline && host.dataset.mcpAppOverlay !== "true") moveAppContainer(host, inline);
}

export function closeMcpAppPanel(id: string) {
  // Ref cleanup must move the live document before React removes its panel.
  if (useMcpAppSurfaces.getState().fileRequests.some(request => request.id === id)) {
    useMcpAppSurfaces.setState(state => ({ fileRequests: state.fileRequests.filter(request => request.id !== id) }));
    return;
  }
  returnFrameToInline(id);
  useMcpAppSurfaces.setState(state => ({ entries: state.entries.map(entry => entry.app.id === id
    ? { ...entry, panelOpen: false, panelTarget: null } : entry) }));
}

export function openMcpAppPanel(id: string) {
  useMcpAppSurfaces.setState(state => ({ entries: state.entries.map(entry => entry.app.id === id
    ? { ...entry, panelOpen: true } : entry) }));
  useAppStore.getState().setRightStackTab(mcpAppTabId(id));
}

export function mountAndOpenMcpAppPanel(app: McpAppReceipt, conversationId: string, file?: FileViewerTab) {
  const state = useAppStore.getState();
  const scopeId = file ? state.conversationId : state.conversationId || conversationId;
  const activate = !file || state.rightStackTab === mcpAppTabId(file.id);
  useMcpAppSurfaces.setState(({ entries, fileRequests }) => {
    const existing = entries.find(entry => entry.app.id === app.id);
    const panel = { app, conversationId, scopeId, file, panelOpen: true, readOnly: Boolean(existing?.readOnly || app.readOnly) };
    return {
      fileRequests: file ? fileRequests.filter(request => request.id !== file.id) : fileRequests,
      entries: existing ? entries.map(entry => entry === existing ? { ...entry, ...panel } : entry)
        : [...entries, { ...panel, inlineTarget: null, panelTarget: null }],
    };
  });
  if (activate) state.setRightStackTab(mcpAppTabId(app.id));
}

export function McpAppInlineSlot({ app, conversationId, readOnly = false, fallback }: {
  app: McpAppReceipt; conversationId: string; readOnly?: boolean; fallback?: ReactNode;
}) {
  const scopeId = useAppStore(state => state.conversationId) || conversationId;
  const conversationReading = useContext(TranscriptConversationReadingContext);
  const turnReading = useContext(TranscriptReadingContext);
  const detailReading = useContext(ProcessDetailReadingContext);
  const rawFallback = useMemo(() => <TranscriptConversationReadingContext.Provider value={conversationReading}>
    <TranscriptReadingContext.Provider value={turnReading}><ProcessDetailReadingContext.Provider value={detailReading}>
      {fallback}
    </ProcessDetailReadingContext.Provider></TranscriptReadingContext.Provider>
  </TranscriptConversationReadingContext.Provider>, [conversationReading, detailReading, fallback, turnReading]);
  const current = useRef<HTMLDivElement | null>(null);
  const bind = useCallback((target: HTMLDivElement | null) => {
    const previous = current.current;
    current.current = target;
    if (!target) {
      const control = controls.get(app.id);
      if (control?.wrapper.parentElement === previous) moveAppContainer(control.wrapper, control.parking);
      useMcpAppSurfaces.setState(state => ({ entries: state.entries.map(entry => entry.app.id === app.id && entry.inlineTarget === previous
        ? { ...entry, inlineTarget: null } : entry) }));
      return;
    }
    useMcpAppSurfaces.setState(state => {
      const entry = state.entries.find(item => item.app.id === app.id);
      return { entries: entry ? state.entries.map(item => item === entry ? { ...item, inlineTarget: target, readOnly, fallback: rawFallback } : item)
        : [...state.entries, { app, conversationId, scopeId, readOnly, inlineTarget: target, panelTarget: null, panelOpen: false, fallback: rawFallback }] };
    });
    const control = controls.get(app.id);
    if (control) moveAppContainer(control.wrapper, target);
  }, [app, conversationId, rawFallback, readOnly, scopeId]);
  return <div ref={bind} className="mc-mcp-app-slot" data-mcp-app-inline-slot={app.id} />;
}

export function McpAppPanelSlot({ id }: { id: string }) {
  const { locale } = useI18n();
  const isEn = locale === "en-US";
  const entry = useMcpAppSurfaces(state => state.entries.find(item => item.app.id === id));
  const request = useMcpAppSurfaces(state => state.fileRequests.find(item => item.id === id));
  const current = useRef<HTMLDivElement | null>(null);
  const bind = useCallback((target: HTMLDivElement | null) => {
    const previous = current.current;
    current.current = target;
    if (!target) returnFrameToInline(id);
    useMcpAppSurfaces.setState(state => ({ entries: state.entries.map(item => item.app.id === id
      && (target !== null || item.panelTarget === previous) ? { ...item, panelTarget: target } : item) }));
  }, [id]);
  if (request?.approval) return <McpFileViewerApproval {...request.approval} />;
  if (request) return <McpFileViewerStatus title={request.title} loading={request.loading} retry={request.retry} />;
  const title = entry?.app.title ?? "MCP App";
  const canReturnInline = Boolean(entry?.inlineTarget);
  return (
    <div className="mc-mcp-app-panel-shell">
      {entry && (
        <div className="mc-mcp-app-panel-toolbar">
          <span className="mc-mcp-app-attribution">{entry.app.server} · {entry.app.title}</span>
          <div className="mc-mcp-app-header-actions">
            <button
              type="button"
              className="mc-mcp-app-expand"
              title={isEn ? "Reload" : "重新加载"}
              aria-label={isEn ? `Reload ${title}` : `重新加载 ${title}`}
              onClick={() => reloadMcpAppSurface(id)}
            >
              <RotateCw size={14} aria-hidden="true" />
            </button>
            {canReturnInline && (
              <button
                type="button"
                className="mc-mcp-app-expand"
                title={isEn ? "Return to inline" : "切回内联"}
                aria-label={isEn ? `Return ${title} to inline` : `切回内联 ${title}`}
                onClick={() => closeMcpAppPanel(id)}
              >
                <Minimize2 size={14} aria-hidden="true" />
              </button>
            )}
          </div>
        </div>
      )}
      {entry?.error && (
        <div className="mc-mcp-app-status mc-mcp-app-status-error mc-mcp-app-panel-status" role="alert">
          <span>{isEn ? `${title} could not be displayed: ${entry.error}` : `${title} 无法显示：${entry.error}`}</span>
          <div className="mc-mcp-app-status-actions">
            <button type="button" className="mc-mcp-app-action-btn" onClick={() => reloadMcpAppSurface(id)}>
              <RotateCw size={13} aria-hidden="true" />
              <span>{isEn ? "Try again" : "重试"}</span>
            </button>
            {canReturnInline && (
              <button type="button" className="mc-mcp-app-action-btn" onClick={() => closeMcpAppPanel(id)}>
                <Minimize2 size={13} aria-hidden="true" />
                <span>{isEn ? "Return inline" : "切回内联"}</span>
              </button>
            )}
          </div>
        </div>
      )}
      <div
        ref={bind}
        className="mc-mcp-app-panel-slot"
        data-mcp-app-side-panel-frame-container="true"
        hidden={Boolean(entry?.error)}
      />
    </div>
  );
}

function AppSurfaceRenderer({ entry }: { entry: AppSurface }) {
  const { locale } = useI18n();
  const isEn = locale === "en-US";
  const [wrapper] = useState(() => document.createElement("div"));
  const parking = useRef<HTMLDivElement>(null);
  const handleStateChange = useCallback((next: { loading: boolean; error?: string; closed: boolean }) => {
    useMcpAppSurfaces.setState(state => {
      const current = state.entries.find(item => item.app.id === entry.app.id);
      if (!current || (current.loading === next.loading && current.error === next.error && current.closed === next.closed)) {
        return state;
      }
      return {
        entries: state.entries.map(item => item.app.id === entry.app.id
          ? { ...item, loading: next.loading, error: next.error, closed: next.closed }
          : item),
      };
    });
  }, [entry.app.id]);
  useLayoutEffect(() => {
    parking.current!.appendChild(wrapper);
    controls.set(entry.app.id, { wrapper, parking: parking.current! });
    const target = useMcpAppSurfaces.getState().entries.find(item => item.app.id === entry.app.id)?.inlineTarget;
    if (target) moveAppContainer(wrapper, target);
    return () => { controls.delete(entry.app.id); wrapper.remove(); };
  }, [entry.app.id, wrapper]);
  return <>
    <div ref={parking} hidden data-mcp-app-parking={entry.app.id} />
    {createPortal(<Suspense fallback={<div className="mc-mcp-app-status">{isEn ? `Loading ${entry.app.title}…` : `正在加载 ${entry.app.title}…`}</div>}><LazyMcpAppRenderer
      app={entry.readOnly ? { ...entry.app, readOnly: true } : entry.app}
      conversationId={entry.conversationId}
      fallback={entry.fallback}
      reloadNonce={entry.reloadNonce ?? 0}
      onStateChange={handleStateChange}
      fullscreenContainer={entry.panelOpen ? entry.panelTarget : null}
      onDisplayModeChange={mode => mode === "fullscreen" ? openMcpAppPanel(entry.app.id) : closeMcpAppPanel(entry.app.id)}
      onFollowUpMessage={entry.readOnly ? undefined : async text => await sendChatMessage({ displayContent: text,
        conversationId: entry.conversationId, allowWhileStreaming: true, awaitAdmission: true,
        busyBehavior: useAppStore.getState().followUpBehavior })}
    /></Suspense>, wrapper)}
  </>;
}

/** Separate from virtual rows and live/history layout; a portal's container never changes. */
export function McpAppSurfaces() {
  const scopeId = useAppStore(state => state.conversationId);
  const entries = useMcpAppSurfaces(state => state.entries);
  const draftId = useAppStore(state => state.activeConversationDraftId);
  const switching = useAppStore(state => state.pendingConversationSwitchId);
  const workspace = useAppStore(state => state.workingDirectory);
  useEffect(() => {
    for (const request of [...useMcpAppSurfaces.getState().fileRequests].reverse()) {
      if (!request.isCurrent()) request.discard();
    }
  }, [scopeId, draftId, switching, workspace]);
  useEffect(() => {
    useMcpAppSurfaces.setState(state => state.entries.some(entry => entry.scopeId !== scopeId)
      ? { entries: state.entries.filter(entry => entry.scopeId === scopeId) } : state);
  }, [scopeId]);
  return <>{entries.filter(entry => entry.scopeId === scopeId).map(entry => <AppSurfaceRenderer key={entry.app.id} entry={entry} />)}</>;
}
