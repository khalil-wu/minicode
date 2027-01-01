import { useAppStore } from "../stores";
import { parseHttpUrl, parseLocalFileUrl } from "../lib/network-target";
import { embeddedBrowserClose, embeddedBrowserNavigate, isDesktop, type EmbeddedBrowserState } from "../desktop/runtime";
import { browserOwnerId, currentBrowserOwnerId, projectBrowserWorkbenchEvent, readBrowserWorkbench, writeBrowserWorkbench } from "../stores/browser-workbench";
import { pushToast } from "../overlays/ToastContainer";
import type { BrowserDeviceViewport } from "../panels/BrowserPageActions";

export type BrowserOpenDisposition = "new-tab" | "new-background-tab";
export interface BrowserOpenOptions {
  conversationId?: string;
  disposition?: BrowserOpenDisposition;
  targetId?: string;
}

interface BrowserRequestBase {
  id: number;
  url: string;
  conversationId: string;
}

export type ClosedBrowserTab = {
  conversationId: string;
  targetId: string;
  url: string;
  viewport: BrowserDeviceViewport | null;
  index: number;
};

type BrowserRequest = BrowserRequestBase & (
  | { kind: "open"; targetId?: string }
  | ({ kind: "reopen" } & ClosedBrowserTab)
  | { kind: "background"; target: EmbeddedBrowserState; phase: "pending" | "ready" | "failed" }
  | { kind: "new" }
  | { kind: "focus-address" }
  | { kind: "resume"; targetId: string }
  | { kind: "present"; target: EmbeddedBrowserState }
  | { kind: "refresh"; workspaceRoot: string }
);

type BrowserRequestListener = (request: BrowserRequest) => void;

const listeners = new Set<BrowserRequestListener>();
let requestSequence = 0;
const pendingRequests = new Map<number, BrowserRequest>();
// Only live/in-flight background pages retain a marker. Their native Close
// event retires it; a draft adoption migrates the same owner and page id.
const backgroundOwners = new Map<string, string>();
type AddressBarFocusHandler = () => boolean;
const addressBarFocusHandlers: AddressBarFocusHandler[] = [];

export function registerAddressBarFocusHandler(handler: AddressBarFocusHandler): () => void {
  addressBarFocusHandlers.push(handler);
  return () => {
    const index = addressBarFocusHandlers.lastIndexOf(handler);
    if (index >= 0) addressBarFocusHandlers.splice(index, 1);
  };
}

export function createManualBrowserTabId(): string {
  return `manual_${crypto.randomUUID()}`;
}

export function isPreviewableHttpUrl(value: string): boolean {
  return parseHttpUrl(value) !== null;
}

export function openWebInBrowser(url: string, options?: BrowserOpenOptions): boolean {
  const parsedUrl = parseHttpUrl(url);
  if (!parsedUrl) return false;
  const state = useAppStore.getState();
  const conversationId = options?.conversationId ?? browserOwnerId(state);
  if (options?.conversationId !== undefined && conversationId !== browserOwnerId(state)) return false;
  if ((options?.conversationId !== undefined || options?.disposition) && state.pendingConversationSwitchId) return false;
  return openBrowserUrl(parsedUrl, conversationId, options?.disposition, options?.targetId);
}

export function openLocalFileInBrowser(url: string, conversationId: string): boolean {
  const parsedUrl = parseLocalFileUrl(url);
  return parsedUrl ? openBrowserUrl(parsedUrl, conversationId) : false;
}

function openBrowserUrl(
  parsedUrl: URL,
  conversationId: string,
  disposition?: BrowserOpenDisposition,
  explicitTargetId?: string,
): boolean {
  if (!conversationId) return false;
  if (disposition === "new-background-tab") {
    return openBackgroundBrowserUrl(parsedUrl.toString(), conversationId, explicitTargetId);
  }
  const state = useAppStore.getState();
  if (conversationId === browserOwnerId(state)) state.setRightStackTab("browser");
  const resolvedTargetId = explicitTargetId?.trim()
    || (disposition === "new-tab" ? createManualBrowserTabId() : undefined);
  const request: BrowserRequest = {
    kind: "open",
    id: ++requestSequence,
    url: parsedUrl.toString(),
    conversationId,
    ...(resolvedTargetId ? { targetId: resolvedTargetId } : {}),
  };
  pendingRequests.set(request.id, request);
  listeners.forEach((listener) => listener(request));
  return true;
}

export function isBackgroundBrowserPage(target: Pick<EmbeddedBrowserState, "id" | "conversationId">): boolean {
  const owner = backgroundOwners.get(target.id);
  return owner !== undefined && owner === currentBrowserOwnerId(target.conversationId);
}

/** Preserve the selected workbench even before a BrowserPanel is mounted. */
export function projectBrowserRequestEvent(event: EmbeddedBrowserState): void {
  const background = isBackgroundBrowserPage(event);
  const owner = background ? currentBrowserOwnerId(event.conversationId) : event.conversationId;
  const activeId = background ? readBrowserWorkbench(owner)?.activeId ?? "" : "";
  projectBrowserWorkbenchEvent(background ? { ...event, conversationId: owner, active: false } : event);
  // The shared projector chooses a first tab for an empty activeId even when
  // active:false. A background open must preserve that empty selection too.
  if (background && event.type !== "closed") {
    const saved = readBrowserWorkbench(owner);
    if (saved && saved.activeId !== activeId) writeBrowserWorkbench(owner, { ...saved, activeId });
  }
  if (event.type === "closed") discardClosedBrowserPresentation(event);
}

function openBackgroundBrowserUrl(url: string, conversationId: string, explicitTargetId?: string): boolean {
  if (!isDesktop()) return false;
  const targetId = explicitTargetId?.trim() || createManualBrowserTabId();
  const request: Extract<BrowserRequest, { kind: "background" }> = {
    kind: "background", id: ++requestSequence, url, conversationId, phase: "pending",
    target: { id: targetId, conversationId, type: "page", url, title: "新标签页", active: false,
      loading: true, canGoBack: false, canGoForward: false },
  };
  backgroundOwners.set(targetId, conversationId);
  pendingRequests.set(request.id, request);
  projectBrowserRequestEvent(request.target);
  listeners.forEach(listener => listener(request));
  // Native create/navigate starts hidden and never focuses the page. The
  // helper owns this one navigation even if no panel can consume requests yet.
  void Promise.resolve().then(() => {
    const owner = backgroundOwners.get(targetId);
    return owner ? embeddedBrowserNavigate(owner, targetId, url) : undefined;
  }).then(target => {
    const owner = backgroundOwners.get(targetId);
    if (!owner) return;
    if (!target || target.id !== targetId || currentBrowserOwnerId(target.conversationId) !== owner) {
      throw new Error("Desktop browser did not confirm the background navigation.");
    }
    request.conversationId = owner;
    request.phase = "ready";
    request.target = { ...target, conversationId: owner, active: false };
    projectBrowserRequestEvent(request.target);
    listeners.forEach(listener => listener(request));
  }).catch(async error => {
    const owner = backgroundOwners.get(targetId);
    if (!owner) return;
    const state = useAppStore.getState();
    if (browserOwnerId(state) === owner && !state.pendingConversationSwitchId) {
      pushToast(error instanceof Error ? error.message : String(error), "error");
    }
    // Retire only this newly-created page. Keep the marker until native Close
    // finishes so loading/error events already in transit cannot select it.
    await Promise.resolve().then(() => embeddedBrowserClose(owner, targetId)).catch(() => false);
    const finalOwner = backgroundOwners.get(targetId) ?? owner;
    if (finalOwner !== owner) await Promise.resolve().then(() => embeddedBrowserClose(finalOwner, targetId)).catch(() => false);
    request.conversationId = finalOwner;
    request.phase = "failed";
    request.target = { ...request.target, conversationId: finalOwner, type: "closed", loading: false };
    projectBrowserRequestEvent(request.target);
    listeners.forEach(listener => listener(request));
  });
  return true;
}

export function openNewBrowserTab(): void {
  const state = useAppStore.getState();
  state.setRightStackTab("browser");
  const request: BrowserRequest = { kind: "new", id: ++requestSequence, url: "", conversationId: browserOwnerId(state) };
  pendingRequests.set(request.id, request);
  listeners.forEach(listener => listener(request));
}

export function focusBrowserAddressBar(): void {
  const state = useAppStore.getState();
  if (state.rightStackTab === "newtab" && !state.pendingConversationSwitchId) {
    for (let i = addressBarFocusHandlers.length - 1; i >= 0; i -= 1) {
      if (addressBarFocusHandlers[i]()) return;
    }
  }
  state.setRightStackTab("browser");
  const request: BrowserRequest = { kind: "focus-address", id: ++requestSequence, url: "", conversationId: browserOwnerId(state) };
  pendingRequests.set(request.id, request);
  listeners.forEach(listener => listener(request));
}

export function refreshWebInBrowser(url: string, conversationId: string, workspaceRoot: string): boolean {
  const parsedUrl = parseHttpUrl(url);
  if (!parsedUrl) return false;
  const request: BrowserRequest = {
    kind: "refresh", id: ++requestSequence, url: parsedUrl.toString(), conversationId, workspaceRoot,
  };
  for (const [id, pending] of pendingRequests) {
    if (pending.kind === "refresh" && pending.conversationId === conversationId && pending.workspaceRoot === workspaceRoot
      && new URL(pending.url).origin === parsedUrl.origin) pendingRequests.delete(id);
  }
  pendingRequests.set(request.id, request);
  listeners.forEach((listener) => listener(request));
  return true;
}

export function returnToBrowserPage(target: { conversationId: string; targetId: string; url: string }): void {
  if (target.conversationId !== browserOwnerId(useAppStore.getState())) return;
  useAppStore.getState().setRightStackTab("browser");
  const request: BrowserRequest = { ...target, kind: "resume", id: ++requestSequence };
  pendingRequests.set(request.id, request);
  listeners.forEach((listener) => listener(request));
}

export function reopenBrowserTab(target: ClosedBrowserTab): void {
  const state = useAppStore.getState();
  if (state.pendingConversationSwitchId || target.conversationId !== browserOwnerId(state)) return;
  state.setRightStackTab("browser");
  const request: BrowserRequest = { ...target, kind: "reopen", id: ++requestSequence };
  pendingRequests.set(request.id, request);
  listeners.forEach(listener => listener(request));
}

export function resumeBrowserTab(targetId: string, url = "", conversationId?: string): boolean {
  const cleanTargetId = targetId.trim();
  if (!cleanTargetId) return false;
  const state = useAppStore.getState();
  const owner = conversationId ?? browserOwnerId(state);
  if (!owner || owner !== browserOwnerId(state)) return false;
  state.setRightStackTab("browser");
  const request: BrowserRequest = {
    kind: "resume",
    id: ++requestSequence,
    conversationId: owner,
    targetId: cleanTargetId,
    url,
  };
  pendingRequests.set(request.id, request);
  listeners.forEach((listener) => listener(request));
  return true;
}

/** Reveal an existing guest, either automatically or after an explicit window move. */
export function presentExistingBrowserPage(target: EmbeddedBrowserState, source: "tool" | "window" = "tool"): void {
  const state = useAppStore.getState();
  if (target.conversationId !== state.conversationId || state.pendingConversationSwitchId
    || (source === "tool" && state.rightStackTabLocked && (!state.rightPanelOpen || state.rightStackTab !== "browser"))) return;
  const request: BrowserRequest = { kind: "present", id: ++requestSequence,
    conversationId: target.conversationId, url: target.url, target };
  pendingRequests.set(request.id, request);
  state.setRightStackTab("browser", { automatic: source === "tool" });
  listeners.forEach((listener) => listener(request));
}

export function discardInactiveBrowserPresentation(): void {
  const state = useAppStore.getState();
  for (const [id, request] of pendingRequests) {
    if (request.kind === "present" && (request.conversationId !== state.conversationId || state.pendingConversationSwitchId
      || !state.rightPanelOpen || state.rightStackTab !== "browser")) pendingRequests.delete(id);
  }
}

export function discardClosedBrowserPresentation(target: Pick<EmbeddedBrowserState, "id" | "conversationId">): void {
  if (isBackgroundBrowserPage(target)) backgroundOwners.delete(target.id);
  for (const [id, request] of pendingRequests) {
    if (request.kind === "present" && request.target.id === target.id
      && request.conversationId === target.conversationId) pendingRequests.delete(id);
    if (request.kind === "background" && request.target.id === target.id
      && currentBrowserOwnerId(request.conversationId) === currentBrowserOwnerId(target.conversationId)) pendingRequests.delete(id);
  }
}

export function transferDraftBrowserRequests(fromOwner: string, toOwner: string): void {
  for (const [id, owner] of backgroundOwners) {
    if (owner === fromOwner) backgroundOwners.set(id, toOwner);
  }
  for (const [id, request] of pendingRequests) {
    if (request.conversationId !== fromOwner) continue;
    if (request.kind === "background") {
      request.conversationId = toOwner;
      request.target = { ...request.target, conversationId: toOwner };
      pendingRequests.set(id, request);
    } else pendingRequests.set(id, { ...request, conversationId: toOwner });
  }
}

export function subscribeBrowserRequests(listener: BrowserRequestListener): () => void {
  listeners.add(listener);
  pendingRequests.forEach((request) => listener(request));
  return () => listeners.delete(listener);
}

export function acknowledgeBrowserRequest(id: number): void {
  pendingRequests.delete(id);
}

export function __resetOpenWebInBrowserForTests(): void {
  pendingRequests.clear();
  backgroundOwners.clear();
  requestSequence = 0;
  listeners.clear();
  addressBarFocusHandlers.length = 0;
}
