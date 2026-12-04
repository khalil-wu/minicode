import { lazy, Suspense, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { create } from "zustand";
import { Minimize2, RotateCw } from "../../lib/icons";
import { useI18n } from "../../i18n";
import { useAppStore } from "../../stores";
import type { McpAppReceipt } from "../../protocol/mcp-app-types";
import { sendChatMessage } from "../sendChatMessage";
import { moveAppContainer } from "./app-container";
import { ProcessDetailReadingContext, TranscriptConversationReadingContext, TranscriptReadingContext } from "../transcriptReadingState";

const LazyMcpAppRenderer = lazy(() => import("./McpAppRenderer").then(module => ({ default: module.McpAppRenderer })));

interface AppSurface {
  app: McpAppReceipt;
  conversationId: string;
  scopeId: string;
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

export const useMcpAppSurfaces = create<{ entries: AppSurface[] }>(() => ({ entries: [] }));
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
  returnFrameToInline(id);
  useMcpAppSurfaces.setState(state => ({ entries: state.entries.map(entry => entry.app.id === id
    ? { ...entry, panelOpen: false, panelTarget: null } : entry) }));
}

export function openMcpAppPanel(id: string) {
  useMcpAppSurfaces.setState(state => ({ entries: state.entries.map(entry => entry.app.id === id
    ? { ...entry, panelOpen: true } : entry) }));
  useAppStore.getState().setRightStackTab(mcpAppTabId(id));
}

export function mountAndOpenMcpAppPanel(app: McpAppReceipt, conversationId: string) {
  const scopeId = useAppStore.getState().conversationId || conversationId;
  useMcpAppSurfaces.setState(state => {
    const existing = state.entries.find(entry => entry.app.id === app.id);
    if (existing) {
      return {
        entries: state.entries.map(entry => entry.app.id === app.id
          ? { ...entry, app, conversationId, scopeId, panelOpen: true }
          : entry),
      };
    }
    return {
      entries: [
        ...state.entries,
        {
          app,
          conversationId,
          scopeId,
          readOnly: Boolean(app.readOnly),
          inlineTarget: null,
          panelTarget: null,
          panelOpen: true,
        },
      ],
    };
  });
  useAppStore.getState().setRightStackTab(mcpAppTabId(app.id));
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
  const current = useRef<HTMLDivElement | null>(null);
  const bind = useCallback((target: HTMLDivElement | null) => {
    const previous = current.current;
    current.current = target;
    if (!target) returnFrameToInline(id);
    useMcpAppSurfaces.setState(state => ({ entries: state.entries.map(item => item.app.id === id
      && (target !== null || item.panelTarget === previous) ? { ...item, panelTarget: target } : item) }));
  }, [id]);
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
  useEffect(() => {
    useMcpAppSurfaces.setState(state => state.entries.some(entry => entry.scopeId !== scopeId)
      ? { entries: state.entries.filter(entry => entry.scopeId === scopeId) } : state);
  }, [scopeId]);
  return <>{entries.filter(entry => entry.scopeId === scopeId).map(entry => <AppSurfaceRenderer key={entry.app.id} entry={entry} />)}</>;
}
