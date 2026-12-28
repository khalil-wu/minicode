import { z } from "zod";
import { canonicalVisualizationPath, visualizationScopeHash } from "./visualization-identity";
import { createVisualizationHostHandlers, readInitialVisualizationWidgetState,
  visualizationVariantsMessageSchema, type VisualizationHostContext, type VisualizationHoverPayload,
  type VisualizationSelectedVariant } from "./visualization-host-handlers";
import { connectVisualizationSandbox, type VisualizationSandboxApi,
  type VisualizationSandboxIdentity } from "./visualization-message-channel";
import { ordinaryVisualizationRunPayload, synchronizeVisualizationContext } from "./visualization-run";
import { visualizationLoadingHeight, visualizationPaintGutter, type VisualizationDisplayMode } from "./visualization-layout";
import { isAbsoluteVisualizationPath } from "./visualization-primitives";
import { saveVisualizationInteraction, type VisualizationJson, type VisualizationReadOwner,
  type VisualizationStateIdentity } from "./visualization-service";
import type { VisualizationStyleVariables, VisualizationTheme } from "./visualization-document";
import { VisualizationConfirmationController } from "./visualization-confirmation";
import type { PreparedVisualizationSandbox, VisualizationSandboxPrewarm } from "./visualization-prewarm";

export interface VisualizationLifecycleResult {
  ok: boolean;
  reason?: string;
  state?: "frozen" | "active";
  error?: string;
}

export interface VisualizationDesktopService {
  prepare(request: { sandboxId: string; initId: string; scopeId: string; locale: string }): Promise<VisualizationSandboxIdentity & { id: string }>;
  release(id: string): Promise<void>;
  consumeUserGesture(identity: { sandboxId: string; initId: string }): Promise<boolean>;
  copyDashboardChart?(identity: { sandboxId: string; initId: string }, bytes: Uint8Array): Promise<boolean>;
  setLifecycle?(id: string, state: "frozen" | "active"): Promise<VisualizationLifecycleResult>;
}

export interface VisualizationFrameOptions {
  owner: VisualizationReadOwner;
  stateIdentity: VisualizationStateIdentity;
  retentionKey: string;
  fragment: string;
  title: string;
  variant: "inline" | "live";
  isWide: boolean;
  isStreaming: boolean;
  allowInteractions: boolean;
  isActive: boolean;
  locale: string;
  windowZoom: number;
  loadingHeight?: number;
  theme: VisualizationTheme;
  styleVariables: VisualizationStyleVariables;
  desktop: VisualizationDesktopService;
  prewarm?: VisualizationSandboxPrewarm | null;
  sender: VisualizationHostContext["sendFollowUp"] | null;
  openExternal: VisualizationHostContext["openExternal"];
  download: VisualizationHostContext["download"];
  securityViolation: VisualizationHostContext["securityViolation"];
  diagnostic: (operation: string, error: unknown) => void;
  onClick?: VisualizationHostContext["clicked"];
  onHover?: (payload: VisualizationHoverPayload) => void;
  onInlineHeightCached?: (height: number, width: number | null) => void;
  onPreviewNavigate?: (direction: "previous" | "next") => void;
  dashboardDocumentState?: VisualizationHostContext["dashboardDocumentState"];
  dashboardBindings?: VisualizationHostContext["dashboardBindings"];
  dashboardSources?: VisualizationHostContext["dashboardSources"];
  dashboardVersionQueries?: VisualizationHostContext["dashboardVersionQueries"];
  consumeDashboardEditGesture?: VisualizationHostContext["consumeDashboardEditGesture"];
  copyDashboardChart?: VisualizationHostContext["copyDashboardChart"];
  notifyImageCopied?: VisualizationHostContext["notifyImageCopied"];
  loadDashboardTextAssets?: VisualizationHostContext["loadDashboardTextAssets"];
  onDashboardTextEdits?: VisualizationHostContext["onDashboardTextEdits"];
  loadDashboardSourcesAsset?: VisualizationHostContext["loadDashboardSourcesAsset"];
  onDashboardSourcesGuestAction?: VisualizationHostContext["onDashboardSourcesGuestAction"];
  onDashboardLayoutChange?: VisualizationHostContext["onDashboardLayoutChange"];
  onDashboardTabLabels?: VisualizationHostContext["onDashboardTabLabels"];
  onDashboardSourceInspection?: VisualizationHostContext["onDashboardSourceInspection"];
  onDashboardView?: VisualizationHostContext["onDashboardView"];
  onDashboardPainted?: () => void;
  waitForDashboardPaint?: boolean;
}

export type VisualizationDashboardOptions = Pick<VisualizationFrameOptions,
  | "dashboardDocumentState"
  | "dashboardBindings"
  | "dashboardSources"
  | "dashboardVersionQueries"
  | "consumeDashboardEditGesture"
  | "copyDashboardChart"
  | "notifyImageCopied"
  | "loadDashboardTextAssets"
  | "onDashboardTextEdits"
  | "loadDashboardSourcesAsset"
  | "onDashboardSourcesGuestAction"
  | "onDashboardLayoutChange"
  | "onDashboardTabLabels"
  | "onDashboardSourceInspection"
  | "onDashboardView"
  | "onDashboardPainted"
  | "waitForDashboardPaint">;

export interface VisualizationRuntimeWarning {
  id: string;
  message: string;
  detail?: string;
}

export interface VisualizationDesignTweak {
  id: string;
  label: string;
  selector?: string;
  property?: string;
  before?: string;
  after?: string;
  enabled: boolean;
}

export interface VisualizationFrameSnapshot {
  status: "pending" | "ready" | "failed";
  ready: boolean;
  error: unknown;
  runtimeWarnings: VisualizationRuntimeWarning[];
  designTweaks: VisualizationDesignTweak[];
  selectedVariants: VisualizationSelectedVariant[];
  height: number;
  width: number;
  measuredWidth: number | null;
  displayMode: VisualizationDisplayMode;
  hovering: boolean;
  touch: boolean;
  fullscreenHeight: number | null;
}

function sameSelectedVariants(
  left: readonly VisualizationSelectedVariant[],
  right: readonly VisualizationSelectedVariant[],
): boolean {
  if (left.length !== right.length) return false;
  return left.every((item, index) => {
    const other = right[index];
    return item.carousel === other.carousel
      && item.variant === other.variant
      && item.label === other.label;
  });
}

const environmentReady = z.object({ type: z.literal("environment_status"), status: z.literal(2) }).loose();
const runComplete = z.object({ type: z.literal("run_complete"), wasFatalError: z.boolean().optional() }).loose();
const runtimeFailure = z.object({ message: z.string().optional(), name: z.string().optional(),
  stack: z.string().optional() }).catch({});
const guestExit = z.object({ reason: z.enum(["clean-exit", "abnormal-exit", "killed", "crashed", "oom",
  "launch-failed", "integrity-failure", "memory-eviction", "still-running"]), exitCode: z.number().int().optional() });

interface VisualizationGuestRun {
  lifetime: AbortController;
  desktop: VisualizationDesktopService;
  prepared: PreparedVisualizationSandbox | null;
  api: VisualizationSandboxApi | null;
  element: (HTMLElement & { destroy?: () => void }) | null;
  identity: (VisualizationSandboxIdentity & { id: string }) | null;
  attachedOnce: boolean;
  environmentReady: boolean;
  contentMeasured: boolean;
  waitingForDashboardPaint: boolean;
  dashboardPaintTimer: ReturnType<typeof setTimeout> | null;
  runtimeErrorReported: boolean;
  failed: boolean;
  lifecycleState: "active" | "frozen";
  desiredLifecycle: "active" | "frozen";
  lifecycleChain: Promise<void>;
}

/** mr0q.K: focused guests report the real input method to the surrounding shell. */
export class VisualizationInputMethodEvent extends Event {
  static eventName = "codexinputmethod";
  constructor(readonly method: "keyboard-navigation" | "keyboard" | "pointer") {
    super(VisualizationInputMethodEvent.eventName, { bubbles: true });
  }
}

/** One guest owns its ports until teardown, independently of event iteration. */
export class VisualizationFrameController {
  private static readonly MAX_AUTO_RECOVERY_ATTEMPTS = 2;
  readonly container = document.createElement("div");
  readonly confirmation = new VisualizationConfirmationController();
  readonly lifetime = new AbortController();
  private listeners = new Set<() => void>();
  private guest: VisualizationGuestRun | null = null;
  private measuredHeight: number | null = null;
  private inlineHeightCache: { fragment: string; height: number; width: number | null } | null = null;
  private ignoreFullscreenHeight: number | null = null;
  private observer: ResizeObserver | null = null;
  private started = false;
  private needsReattachRender = false;
  private autoRecoveryAttempts = 0;
  private lifecycleReloadAttempts = 0;
  private recoveryScheduled = false;
  private documentSandboxId: string | null = null;
  private documentScopeId: string | null = null;
  private interactionTouched = false;
  private persistedNonEmptyInteraction = false;
  private lastSyncedInteractionSignature: string | null = null;
  private interactionSaveChain: Promise<void> = Promise.resolve();
  private interactionSaveVersion = 0;
  private pendingDashboardEditGesture: { action: "layout" | "controls"; resetKey: string; expires: number } | null = null;
  private snapshot: VisualizationFrameSnapshot = { status: "pending", ready: false, error: null,
    runtimeWarnings: [], designTweaks: [], selectedVariants: [],
    height: visualizationLoadingHeight, width: 0, measuredWidth: null,
    displayMode: "inline", hovering: false, touch: false, fullscreenHeight: null };

  constructor(private options: VisualizationFrameOptions,
    readonly sandboxId = `visualization-${visualizationScopeHash(crypto.randomUUID())}`,
    cachedHeight?: { fragment: string; height: number; width: number | null }) {
    this.container.className = "mc-visualization-document";
    this.container.setAttribute("role", "group");
    this.inlineHeightCache = cachedHeight ?? null;
    this.snapshot.height = cachedHeight?.fragment === options.fragment ? cachedHeight.height
      : options.loadingHeight ?? visualizationLoadingHeight;
  }
  getSnapshot = () => this.snapshot;
  subscribe = (listener: () => void) => { this.listeners.add(listener); return () => this.listeners.delete(listener); };
  get isDisposed() { return this.lifetime.signal.aborted; }
  get canExpand() {
    return this.options.allowInteractions && !this.options.isStreaming
      && this.options.variant === "inline" && this.options.isWide;
  }
  private active = () => !this.isDisposed && this.options.isActive;
  private patch(update: Partial<VisualizationFrameSnapshot>) {
    this.snapshot = { ...this.snapshot, ...update };
    this.paint();
    for (const listener of this.listeners) listener();
  }
  private paint() {
    const element = this.guest?.element;
    if (element == null) return;
    const height = this.snapshot.displayMode === "fullscreen"
      ? this.snapshot.fullscreenHeight ?? this.snapshot.height : this.snapshot.height;
    element.style.height = `${height + visualizationPaintGutter}px`;
    // Runtime failure retains an already rendered document and its real error.
    element.style.visibility = this.snapshot.ready ? "visible" : "hidden";
    element.inert = !this.snapshot.ready || !this.active();
    if (!this.snapshot.ready) element.setAttribute("aria-hidden", "true");
    else element.removeAttribute("aria-hidden");
  }
  private measure = () => {
    if (!this.active()) return;
    const inset = this.options.styleVariables["--page-content-inline-inset"]
      ?? this.options.styleVariables["--visualize-paint-gutter"];
    const node = this.guest?.element ?? this.container;
    const width = Math.max(0, Math.round((node.parentElement?.clientWidth ?? node.clientWidth)
      - 2 * Number.parseFloat(inset)));
    if (width === this.snapshot.width) return;
    this.patch({ width });
    const guest = this.guest;
    if (guest?.api != null) void this.sync(guest).catch(error => this.fail(guest, error));
  };
  private sync(guest: VisualizationGuestRun) {
    return synchronizeVisualizationContext(guest.api!, { width: this.snapshot.width, locale: this.options.locale,
      theme: this.options.theme, styleVariables: this.options.styleVariables,
      canExpand: this.canExpand, displayMode: this.snapshot.displayMode });
  }
  private fail = (guest: VisualizationGuestRun, error: unknown) => {
    if (this.guest === guest && !guest.lifetime.signal.aborted && !this.isDisposed && !guest.failed) {
      guest.failed = true;
      this.options.diagnostic("visualization_sandbox.runtime_failed", error);
      this.patch({ status: "failed", error });
    }
  };
  private reportRuntimeFailure = (guest: VisualizationGuestRun, payload: unknown) => {
    if (guest.runtimeErrorReported) return;
    guest.runtimeErrorReported = true;
    const data = runtimeFailure.parse(payload);
    const error = Error(data.message ?? "Inline visualization failed");
    error.name = data.name ?? "InlineVisualizationError";
    if (data.stack !== undefined) error.stack = data.stack;
    this.fail(guest, error);
  };
  reportRuntimeWarning = (payload: unknown) => {
    const data = runtimeFailure.parse(payload);
    const message = (data.message || (typeof payload === "string" ? payload : "")).trim();
    if (!message) return;
    const detail = data.stack?.trim() || (data.name && data.name !== message ? data.name : undefined);
    const existing = this.snapshot.runtimeWarnings;
    if (existing.some(entry => entry.message === message && entry.detail === detail)) return;
    const next: VisualizationRuntimeWarning = {
      id: `warn-${existing.length + 1}-${Date.now()}`,
      message,
      detail,
    };
    this.patch({ runtimeWarnings: [...existing.slice(-9), next] });
  };
  dismissRuntimeWarning = (id?: string) => {
    const next = id ? this.snapshot.runtimeWarnings.filter(entry => entry.id !== id) : [];
    this.patch({ runtimeWarnings: next });
  };
  private canPersistInteraction(): boolean {
    const { owner, stateIdentity, allowInteractions } = this.options;
    return this.active()
      && allowInteractions
      && Boolean(owner.sessionId && owner.displayHostId && owner.displayThreadId)
      && Boolean(stateIdentity.hostId && stateIdentity.threadId)
      && stateIdentity.hostId === owner.displayHostId
      && stateIdentity.threadId === owner.displayThreadId
      && isAbsoluteVisualizationPath(stateIdentity.path);
  }
  private buildInteractionContext(): VisualizationJson {
    const edits = this.snapshot.designTweaks
      .filter(item => item.enabled)
      .map(({ id, label, selector, property, before, after }) => ({
        id,
        label,
        ...(selector ? { selector } : {}),
        ...(property ? { property } : {}),
        ...(before !== undefined ? { before } : {}),
        ...(after !== undefined ? { after } : {}),
      }));
    const selectedVariants = this.snapshot.selectedVariants.map(({ carousel, label, variant }) => ({
      carousel,
      ...(label !== undefined ? { label } : {}),
      variant,
    }));
    if (edits.length === 0 && selectedVariants.length === 0) return null;
    return {
      edits,
      ...(selectedVariants.length > 0 ? { selectedVariants } : {}),
    };
  }
  private persistInteractionContext(): void {
    if (!this.canPersistInteraction() || typeof saveVisualizationInteraction !== "function") return;
    const context = this.buildInteractionContext();
    if (context === null && !this.interactionTouched && !this.persistedNonEmptyInteraction) return;
    const owner = { ...this.options.owner };
    const path = this.options.stateIdentity.path;
    const signature = JSON.stringify([owner.sessionId, owner.displayHostId, owner.displayThreadId, path, context]);
    if (signature === this.lastSyncedInteractionSignature) return;
    const version = ++this.interactionSaveVersion;
    this.interactionSaveChain = this.interactionSaveChain.then(async () => {
      if (this.isDisposed || version !== this.interactionSaveVersion || !this.canPersistInteraction()) return;
      if (this.options.owner.sessionId !== owner.sessionId
        || this.options.owner.displayHostId !== owner.displayHostId
        || this.options.owner.displayThreadId !== owner.displayThreadId
        || this.options.stateIdentity.path !== path) {
        return;
      }
      const result = await saveVisualizationInteraction(owner, path, context, this.lifetime.signal);
      if (result?.ok) {
        this.lastSyncedInteractionSignature = signature;
        this.persistedNonEmptyInteraction = context !== null;
      }
    }).catch(error => {
      if (this.lifetime.signal.aborted) return;
      this.options.diagnostic("visualization_interaction.save_failed", error);
    });
  }
  setSelectedVariants = (variants: VisualizationSelectedVariant[]): boolean => {
    const normalized = variants.map(({ carousel, label, variant }) => ({
      carousel,
      ...(label !== undefined ? { label } : {}),
      variant,
    }));
    if (sameSelectedVariants(this.snapshot.selectedVariants, normalized)
      && !(normalized.length === 0 && this.persistedNonEmptyInteraction)) {
      return false;
    }
    this.interactionTouched = true;
    this.patch({ selectedVariants: normalized });
    this.persistInteractionContext();
    return true;
  };
  handleAnnotationMessage = async (payload: unknown): Promise<unknown> => {
    if (payload && typeof payload === "object" && (payload as { type?: unknown }).type === "variants") {
      const parsed = visualizationVariantsMessageSchema.safeParse(payload);
      if (!parsed.success) throw Error("Inline visualizations cannot call tools");
      this.setSelectedVariants(parsed.data.selectedVariants);
      return {};
    }
    return this.recordDesignTweaks(payload);
  };
  recordDesignTweaks = (payload: unknown): { ok: true; count: number } => {
    if (payload && typeof payload === "object" && (payload as { type?: unknown }).type === "variants") {
      const parsedVariants = visualizationVariantsMessageSchema.safeParse(payload);
      if (parsedVariants.success) {
        this.setSelectedVariants(parsedVariants.data.selectedVariants);
        return { ok: true, count: this.snapshot.selectedVariants.length };
      }
      return { ok: true, count: this.snapshot.designTweaks.length };
    }
    const rawItems = Array.isArray(payload)
      ? payload
      : payload && typeof payload === "object" && Array.isArray((payload as { changes?: unknown }).changes)
        ? (payload as { changes: unknown[] }).changes
        : payload && typeof payload === "object"
          ? [payload]
          : [];
    const parsed: VisualizationDesignTweak[] = [];
    for (const raw of rawItems) {
      if (!raw || typeof raw !== "object") continue;
      const item = raw as Record<string, unknown>;
      const property = typeof item.property === "string" ? item.property.trim() : undefined;
      const selector = typeof item.selector === "string" ? item.selector.trim() : undefined;
      const before = typeof item.before === "string" ? item.before : item.before != null ? String(item.before) : undefined;
      const after = typeof item.after === "string" ? item.after : item.after != null ? String(item.after) : undefined;
      const label = typeof item.label === "string" && item.label.trim()
        ? item.label.trim()
        : [selector, property, after !== undefined ? `= ${after}` : ""].filter(Boolean).join(" ").trim();
      if (!label) continue;
      const id = typeof item.id === "string" && item.id.trim()
        ? item.id.trim()
        : `${selector ?? ""}:${property ?? label}`;
      parsed.push({
        id,
        label,
        selector,
        property,
        before,
        after,
        enabled: item.enabled !== false,
      });
    }
    if (parsed.length > 0) {
      const merged = new Map(this.snapshot.designTweaks.map(entry => [entry.id, entry]));
      for (const item of parsed) merged.set(item.id, item);
      this.interactionTouched = true;
      this.patch({ designTweaks: [...merged.values()] });
      this.persistInteractionContext();
    }
    return { ok: true, count: this.snapshot.designTweaks.length };
  };
  toggleDesignTweak = (id: string) => {
    this.interactionTouched = true;
    this.patch({
      designTweaks: this.snapshot.designTweaks.map(item => item.id === id ? { ...item, enabled: !item.enabled } : item),
    });
    this.persistInteractionContext();
  };
  clearDesignTweaks = () => {
    if (this.snapshot.designTweaks.length === 0) return;
    this.interactionTouched = true;
    this.patch({ designTweaks: [] });
    this.persistInteractionContext();
  };
  applyDesignTweaks = async (): Promise<boolean> => {
    const selected = this.snapshot.designTweaks.filter(item => item.enabled);
    if (selected.length === 0 || !this.options.allowInteractions || !this.options.sender) return false;
    const summaryLines = selected.map(item => {
      const detail = item.before !== undefined && item.after !== undefined
        ? `${item.label} (${item.before} -> ${item.after})`
        : item.label;
      return `- ${detail}`;
    });
    const prompt = `Apply these visualization design tweaks to ${this.options.stateIdentity.path}:\n${summaryLines.join("\n")}`;
    await this.options.sender({
      prompt,
      title: "Apply design tweaks",
      untrustedAppMessage: {
        source: "visualization",
        sourceId: this.sandboxId,
        text: prompt,
        structuredContent: {
          designTweaks: selected.map(({ id, label, selector, property, before, after }) => ({
            id,
            label,
            ...(selector ? { selector } : {}),
            ...(property ? { property } : {}),
            ...(before !== undefined ? { before } : {}),
            ...(after !== undefined ? { after } : {}),
          })),
          ...(this.snapshot.selectedVariants.length > 0 ? {
            selectedVariants: this.snapshot.selectedVariants.map(({ carousel, label, variant }) => ({
              carousel,
              ...(label !== undefined ? { label } : {}),
              variant,
            })),
          } : {}),
        },
      },
    }, this.lifetime.signal);
    this.clearDesignTweaks();
    return true;
  };
  private scheduleLifecycleReload() {
    if (this.recoveryScheduled || this.isDisposed) return;
    this.recoveryScheduled = true;
    queueMicrotask(() => {
      this.recoveryScheduled = false;
      if (this.isDisposed || !this.active() || !this.container.isConnected
        || this.guest !== null || !this.needsReattachRender) {
        return;
      }
      this.needsReattachRender = false;
      void this.render(this.retryId(this.documentSandboxId ?? this.sandboxId), false, false);
    });
  }
  private handleLifecycleFailure(
    guest: VisualizationGuestRun,
    surfaceId: string,
    desired: "active" | "frozen",
    element: HTMLElement,
    diagnosticName: "visualization_sandbox.lifecycle_rejected" | "visualization_sandbox.lifecycle_failed",
    detail: Record<string, unknown>,
  ) {
    this.options.diagnostic(diagnosticName, { id: surfaceId, state: desired, ...detail });
    if (guest.desiredLifecycle !== desired) return;
    guest.desiredLifecycle = guest.lifecycleState;
    // Matches upstream webview.asar 881902 @271847: if the guest is still connected
    // when setLifecycle fails, reload it instead of leaving it in an unknown lifecycle state.
    if (!element.isConnected || guest.identity?.id !== surfaceId || guest.element !== element) return;
    if (desired === "active" && this.lifecycleReloadAttempts >= VisualizationFrameController.MAX_AUTO_RECOVERY_ATTEMPTS) {
      return;
    }
    if (this.active() && this.lifecycleReloadAttempts >= VisualizationFrameController.MAX_AUTO_RECOVERY_ATTEMPTS) {
      return;
    }
    this.closeGuest(guest);
    this.needsReattachRender = true;
    this.patch({ status: "pending", ready: false, error: null, hovering: false, touch: false });
    if (this.active()) {
      this.lifecycleReloadAttempts += 1;
      this.scheduleLifecycleReload();
    }
  }
  private syncGuestLifecycle(guest = this.guest) {
    if (guest === null || this.guest !== guest || guest.lifetime.signal.aborted || this.isDisposed) return;
    const setLifecycle = guest.desktop.setLifecycle;
    if (typeof setLifecycle !== "function") return;
    const identity = guest.identity;
    const element = guest.element;
    if (!guest.environmentReady || identity === null || element == null || !element.isConnected) return;
    if (typeof HTMLIFrameElement !== "undefined" && element instanceof HTMLIFrameElement) return;
    const desired: "active" | "frozen" = this.active() ? "active" : "frozen";
    if (guest.desiredLifecycle === desired) return;
    guest.desiredLifecycle = desired;
    const surfaceId = identity.id;
    // Matches upstream webview.asar 881902 @271847: serialize frozen/active transitions so active never overtakes frozen.
    guest.lifecycleChain = guest.lifecycleChain.then(async () => {
      if (this.guest !== guest || guest.lifetime.signal.aborted || this.isDisposed) return;
      if (guest.identity?.id !== surfaceId || guest.element !== element || !element.isConnected) return;
      if (guest.desiredLifecycle !== desired || guest.lifecycleState === desired) return;
      try {
        const result = await setLifecycle.call(guest.desktop, surfaceId, desired);
        if (this.guest !== guest || guest.lifetime.signal.aborted || this.isDisposed) return;
        if (result?.ok) {
          guest.lifecycleState = desired;
          if (desired === "active") this.lifecycleReloadAttempts = 0;
        } else {
          this.handleLifecycleFailure(guest, surfaceId, desired, element, "visualization_sandbox.lifecycle_rejected", { result });
        }
      } catch (error) {
        if (this.guest !== guest || guest.lifetime.signal.aborted || this.isDisposed) return;
        this.handleLifecycleFailure(guest, surfaceId, desired, element, "visualization_sandbox.lifecycle_failed", { error });
      }
    });
  }
  private completeReadyIfPainted(guest: VisualizationGuestRun) {
    if (this.guest !== guest || guest.lifetime.signal.aborted || this.isDisposed || guest.failed) return;
    if (!guest.environmentReady || !guest.contentMeasured) return;
    if (guest.waitingForDashboardPaint) {
      if (guest.dashboardPaintTimer === null && guest.api !== null) {
        const api = guest.api;
        const setPaintRequested = (requested: boolean) => {
          void api.setAdditionalGlobals({ additionalGlobals: { dashboardPaintRequested: requested } })
            .catch(error => this.options.diagnostic("visualization_sandbox.paint_request_failed", error));
        };
        guest.dashboardPaintTimer = setTimeout(() => {
          guest.dashboardPaintTimer = null;
          setPaintRequested(false);
          guest.waitingForDashboardPaint = false;
          this.completeReadyIfPainted(guest);
        }, 5_000);
        setPaintRequested(true);
      }
      return;
    }
    if (this.snapshot.status !== "failed") this.autoRecoveryAttempts = 0;
    this.patch({ ready: true, ...(this.snapshot.status !== "failed" ? { status: "ready" as const } : {}) });
  }
  private measured = (guest: VisualizationGuestRun, height: number, width: number | null) => {
    if (this.guest !== guest || guest.lifetime.signal.aborted) return;
    guest.contentMeasured = true;
    if (this.snapshot.displayMode === "fullscreen" && this.ignoreFullscreenHeight !== null) {
      const echo = this.ignoreFullscreenHeight;
      this.ignoreFullscreenHeight = null;
      if (height === echo) return;
    }
    const inline = this.snapshot.displayMode === "inline" || this.measuredHeight === null;
    if (inline) {
      this.measuredHeight = height;
      this.inlineHeightCache = { fragment: this.options.fragment, height, width };
      this.options.onInlineHeightCached?.(height, width);
    }
    const ready = guest.environmentReady && guest.contentMeasured && !guest.waitingForDashboardPaint;
    if (ready && this.snapshot.status !== "failed") this.autoRecoveryAttempts = 0;
    this.patch({ ...(this.snapshot.displayMode === "fullscreen" ? { fullscreenHeight: height } : {}),
      ...(inline ? { height, measuredWidth: width } : {}), ready,
      ...(ready && this.snapshot.status !== "failed" ? { status: "ready" as const } : {}) });
    if (guest.environmentReady && guest.contentMeasured && guest.waitingForDashboardPaint) {
      this.completeReadyIfPainted(guest);
    }
  };
  private scheduleActiveRecovery() {
    if (this.recoveryScheduled || this.isDisposed) return;
    this.recoveryScheduled = true;
    queueMicrotask(() => {
      this.recoveryScheduled = false;
      if (this.isDisposed || !this.active() || !this.container.isConnected
        || this.guest !== null || !this.needsReattachRender) {
        return;
      }
      if (this.autoRecoveryAttempts >= VisualizationFrameController.MAX_AUTO_RECOVERY_ATTEMPTS) {
        this.needsReattachRender = false;
        const error = Error("The visualization renderer stopped");
        error.name = "VisualizationRendererStopped";
        this.options.diagnostic("visualization_sandbox.runtime_failed", error);
        this.patch({ status: "failed", error, ready: false, hovering: false });
        return;
      }
      this.autoRecoveryAttempts += 1;
      this.needsReattachRender = false;
      void this.render(this.retryId(this.documentSandboxId ?? this.sandboxId), false, false);
    });
  }
  private canUseDashboardDocument(guest: VisualizationGuestRun, requireInteract: boolean): boolean {
    if (this.guest !== guest || !this.active()) return false;
    if (requireInteract && !this.options.allowInteractions) return false;
    const element = guest.element;
    if (element == null || element.inert || !element.isConnected) return false;
    if (!this.container.contains(element) || this.container.ownerDocument.hidden) return false;
    return true;
  }
  private isDashboardReadyForEdit(guest: VisualizationGuestRun): boolean {
    if (!this.canUseDashboardDocument(guest, true) || !guest.environmentReady || guest.failed) return false;
    const state = this.options.dashboardDocumentState?.();
    return state?.dashboardVisible === true
      && state.dashboardAnnotateMode !== true
      && state.dashboardEditMode === true;
  }
  update(options: VisualizationFrameOptions) {
    const previous = this.options;
    const previousResetKey = previous.dashboardDocumentState?.()?.dashboardLayoutResetKey;
    const identityChanged = previous.owner.sessionId !== options.owner.sessionId
      || previous.owner.displayThreadId !== options.owner.displayThreadId
      || previous.owner.displayHostId !== options.owner.displayHostId
      || previous.stateIdentity.hostId !== options.stateIdentity.hostId
      || previous.stateIdentity.threadId !== options.stateIdentity.threadId
      || previous.stateIdentity.path !== options.stateIdentity.path;
    const newDocument = previous.fragment !== options.fragment || previous.locale !== options.locale
      || previous.allowInteractions !== options.allowInteractions || previous.variant !== options.variant
      || previous.owner.sourceThreadId !== options.owner.sourceThreadId
      || previous.owner.turnId !== options.owner.turnId
      || previous.owner.environmentId !== options.owner.environmentId
      || identityChanged;
    this.options = options;
    const nextResetKey = options.dashboardDocumentState?.()?.dashboardLayoutResetKey;
    if (this.guest?.element != null) this.guest.element.title = options.title;
    if (!options.isActive) {
      this.pendingDashboardEditGesture = null;
      this.interactionSaveVersion += 1;
      this.confirmation.cancel(); this.setDisplayMode("inline");
      this.patch({ hovering: false, touch: false });
    } else if (!this.canExpand && this.snapshot.displayMode === "fullscreen") this.setDisplayMode("inline");
    if (newDocument || previousResetKey !== nextResetKey) {
      this.pendingDashboardEditGesture = null;
    }
    if (newDocument && this.started && !this.isDisposed) {
      if (this.snapshot.selectedVariants.length > 0 || this.snapshot.designTweaks.length > 0) {
        this.patch({ selectedVariants: [], designTweaks: [] });
      }
      if (identityChanged) {
        this.interactionSaveVersion += 1;
        this.interactionTouched = false;
        this.persistedNonEmptyInteraction = false;
        this.lastSyncedInteractionSignature = null;
      } else if (this.persistedNonEmptyInteraction) {
        this.interactionTouched = true;
        this.persistInteractionContext();
      }
      this.needsReattachRender = false;
      this.autoRecoveryAttempts = 0;
      this.lifecycleReloadAttempts = 0;
      void this.reload();
      return;
    }
    if (this.canPersistInteraction() && (this.interactionTouched
      || this.snapshot.selectedVariants.length > 0
      || this.snapshot.designTweaks.some(item => item.enabled))) {
      this.persistInteractionContext();
    } else if (!this.canPersistInteraction()) {
      this.interactionSaveVersion += 1;
    }
    if (
      options.isActive
      && this.started
      && !this.isDisposed
      && this.container.isConnected
      && (this.needsReattachRender || (this.guest === null && this.snapshot.status === "pending"))
    ) {
      this.needsReattachRender = false;
      this.autoRecoveryAttempts = 0;
      this.lifecycleReloadAttempts = 0;
      void this.reload();
      return;
    }
    this.measure();
    this.paint();
    this.syncGuestLifecycle();
    const guest = this.guest;
    if (guest?.api != null && this.active()) void this.sync(guest).catch(error => this.fail(guest, error));
  }
  setDisplayMode = (mode: VisualizationDisplayMode): { mode: VisualizationDisplayMode } => {
    if (mode === "fullscreen" && (!this.active() || !this.canExpand)) return { mode: this.snapshot.displayMode };
    if (mode !== this.snapshot.displayMode) {
      this.ignoreFullscreenHeight = mode === "fullscreen" && this.snapshot.fullscreenHeight !== null
        && this.snapshot.fullscreenHeight !== this.measuredHeight ? this.measuredHeight : null;
      this.patch({ displayMode: mode });
      const guest = this.guest;
      if (guest?.api != null && this.active()) void this.sync(guest).catch(error => this.fail(guest, error));
    }
    return { mode: this.snapshot.displayMode };
  };
  focus = () => this.guest?.element?.focus();
  dismissError = () => this.patch({ error: null });
  dismissErrorIf = (error: unknown) => { if (this.snapshot.error === error) this.dismissError(); };
  previewKey = (key: "ArrowLeft" | "ArrowRight" | "Escape") => {
    if (!this.active() || this.snapshot.displayMode !== "fullscreen") return;
    if (key === "Escape") this.setDisplayMode("inline");
    else if (key === "ArrowLeft") this.options.onPreviewNavigate?.("previous");
    else if (key === "ArrowRight") this.options.onPreviewNavigate?.("next");
  };
  async start() {
    if (this.started || this.isDisposed) return;
    this.started = true;
    this.needsReattachRender = false;
    this.measure();
    if (typeof ResizeObserver !== "undefined") {
      this.observer = new ResizeObserver(this.measure);
      this.observer.observe(this.container);
    }
    await this.render(this.sandboxId, true, true);
  }
  reload = () => {
    if (this.isDisposed) return Promise.resolve();
    this.needsReattachRender = false;
    this.autoRecoveryAttempts = 0;
    this.lifecycleReloadAttempts = 0;
    this.closeGuest();
    this.measuredHeight = null; this.ignoreFullscreenHeight = null;
    const cached = this.inlineHeightCache?.fragment === this.options.fragment ? this.inlineHeightCache : null;
    this.patch({ status: "pending", ready: false, error: null, height: cached?.height ?? this.options.loadingHeight ?? visualizationLoadingHeight,
      measuredWidth: null, fullscreenHeight: null, hovering: false, touch: false });
    return this.render(this.documentSandboxId ?? this.sandboxId, true);
  };
  private async render(sandboxId: string, canRetry: boolean, claimPrepared = false): Promise<void> {
    const options = this.options;
    const prepared = claimPrepared && this.documentSandboxId === null ? options.prewarm?.claim(options.locale) ?? null : null;
    const runtimeSandboxId = prepared?.sandboxId ?? sandboxId;
    this.documentSandboxId ??= runtimeSandboxId;
    this.documentScopeId ??= prepared?.sandboxId ?? options.owner.displayThreadId;
    const guest: VisualizationGuestRun = { lifetime: new AbortController(), desktop: options.desktop,
      prepared,
      api: null, element: null, identity: null, attachedOnce: prepared !== null, environmentReady: false, contentMeasured: false,
      waitingForDashboardPaint: Boolean(options.waitForDashboardPaint), dashboardPaintTimer: null,
      runtimeErrorReported: false, failed: false,
      lifecycleState: "active", desiredLifecycle: "active", lifecycleChain: Promise.resolve() };
    const signal = guest.lifetime.signal;
    this.guest = guest;
    try {
      const element = prepared?.element ?? document.createElement("webview") as HTMLElement & { destroy?: () => void };
      element.setAttribute("title", this.options.title);
      element.className = "mc-visualization-webview";
      guest.element = element;
      this.paint();
      const departed = (event: Event & { details?: unknown }) => {
        if (signal.aborted || this.guest !== guest) return;
        const details = guestExit.safeParse(event.details).data;
        if (
          guest.prepared !== null
          && !guest.environmentReady
          && !guest.contentMeasured
          && !guest.failed
          && canRetry
          && this.active()
        ) {
          this.options.diagnostic("visualization_sandbox.prewarm_fallback", {
            type: event.type,
            details,
            identity: guest.identity,
            connected: element.isConnected,
            isActive: this.options.isActive,
          });
          this.closeGuest(guest);
          void this.render(this.retryId(runtimeSandboxId), false, false);
          return;
        }
        const detachedOrInactiveExit = !element.isConnected
          || (!this.options.isActive && (
            event.type === "destroyed"
            || details?.reason === "clean-exit"
            || details?.reason === "memory-eviction"
          ));
        if (detachedOrInactiveExit) {
          this.options.diagnostic("visualization_sandbox.guest_detached", {
            type: event.type,
            details,
            identity: guest.identity,
            connected: element.isConnected,
            isActive: this.options.isActive,
          });
          this.closeGuest(guest);
          this.needsReattachRender = true;
          this.patch({ status: "pending", ready: false, error: null, hovering: false, touch: false });
          if (this.active()) this.scheduleActiveRecovery();
          return;
        }
        this.options.diagnostic("visualization_sandbox.guest_exit", { type: event.type, details, identity: guest.identity });
        if (guest.api === null && !guest.failed) {
          if (event.type === "render-process-gone" && details?.reason === "clean-exit") return;
          if (canRetry) { this.closeGuest(guest); void this.render(this.retryId(runtimeSandboxId), false, false); return; }
        }
        const error = Error("The visualization renderer stopped");
        error.name = "VisualizationRendererStopped";
        this.options.diagnostic("visualization_sandbox.runtime_failed", error);
        this.closeGuest(guest);
        this.patch({ status: "failed", error, ready: false, hovering: false });
      };
      const reattached = () => {
        if (signal.aborted || this.guest !== guest) return;
        if (!guest.attachedOnce) {
          guest.attachedOnce = true;
          return;
        }
        if (guest.api === null) return;
        this.options.diagnostic("visualization_sandbox.guest_reattached", {
          identity: guest.identity,
          isActive: this.options.isActive,
          connected: element.isConnected,
        });
        this.closeGuest(guest);
        if (this.active() && this.container.isConnected) {
          void this.reload();
          return;
        }
        this.needsReattachRender = true;
        this.patch({ status: "pending", ready: false, error: null, hovering: false, touch: false });
      };
      element.addEventListener("render-process-gone", departed, { signal });
      element.addEventListener("destroyed", departed, { signal });
      element.addEventListener("did-attach", reattached, { signal });
      const capability = crypto.randomUUID();
      const controller = this;
      const handlers = (identity: VisualizationSandboxIdentity & { id: string }) => {
        guest.identity = identity;
        return createVisualizationHostHandlers({ identity, owner: options.owner, statePath: options.stateIdentity.path,
        widgetId: canonicalVisualizationPath(options.stateIdentity.path), downloadCapability: capability,
        signal, active: () => this.guest === guest && this.active(), allowInteractions: () => this.options.allowInteractions,
        hasFollowUpTarget: () => this.options.sender !== null,
        consumeNativeGesture: () => guest.desktop.consumeUserGesture(identity),
        heightMeasured: (height, width) => this.measured(guest, height, width), documentReady: () => {},
        reportError: error => this.reportRuntimeFailure(guest, error),
        reportWarning: warning => this.reportRuntimeWarning(warning),
        requestDisplayMode: this.setDisplayMode, openExternal: href => this.options.openExternal(href),
        download: (blob, name) => this.options.download(blob, name), confirmFollowUp: this.confirmation.request,
        sendFollowUp: (request, followUpSignal) => {
          if (!this.options.allowInteractions || !this.options.sender) {
            return Promise.reject(new Error("Follow-up interactions are unavailable"));
          }
          return this.options.sender(request, followUpSignal);
        },
        inputMethod: method => {
          if (this.container.contains(this.container.ownerDocument.activeElement)) {
            this.container.dispatchEvent(new VisualizationInputMethodEvent(method));
          }
        },
        clicked: payload => this.options.onClick?.(payload),
        hover: payload => {
          this.patch({ hovering: payload.isHovering, touch: payload.pointerType === "touch" });
          this.options.onHover?.({ ...payload,
            target: this.options.allowInteractions && payload.isHovering && payload.pointerType !== "touch" ? payload.target : undefined,
            eventTime: Math.min(payload.eventTime, performance.timeOrigin + performance.now()) });
        },
        previewKey: this.previewKey,
        annotations: async payload => this.handleAnnotationMessage(payload),
        dashboardDocumentState: () => this.canUseDashboardDocument(guest, false)
          ? this.options.dashboardDocumentState?.()
          : undefined,
        isDashboardReady: () => guest.environmentReady && !guest.failed,
        get dashboardBindings() { return controller.options.dashboardBindings; },
        get dashboardSources() { return controller.options.dashboardSources; },
        get dashboardVersionQueries() { return controller.options.dashboardVersionQueries; },
        dashboardPainted: () => {
          if (guest.dashboardPaintTimer !== null) {
            clearTimeout(guest.dashboardPaintTimer);
            guest.dashboardPaintTimer = null;
          }
          guest.waitingForDashboardPaint = false;
          this.options.onDashboardPainted?.();
          this.completeReadyIfPainted(guest);
        },
        get copyDashboardChart() {
          if (controller.options.copyDashboardChart != null) return controller.options.copyDashboardChart;
          return typeof guest.desktop.copyDashboardChart === "function"
            ? (bytes: Uint8Array) => guest.desktop.copyDashboardChart!({ sandboxId: identity.sandboxId, initId: identity.initId }, bytes)
            : undefined;
        },
        get notifyImageCopied() { return controller.options.notifyImageCopied; },
        get loadDashboardTextAssets() { return controller.options.loadDashboardTextAssets; },
        get onDashboardTextEdits() { return controller.options.onDashboardTextEdits; },
        get loadDashboardSourcesAsset() { return controller.options.loadDashboardSourcesAsset; },
        get onDashboardSourcesGuestAction() { return controller.options.onDashboardSourcesGuestAction; },
        recordDashboardEditGesture: (action, resetKey) => {
          if (!this.isDashboardReadyForEdit(guest)) return false;
          if (this.options.dashboardDocumentState?.()?.dashboardLayoutResetKey !== resetKey) return false;
          this.pendingDashboardEditGesture = { action, resetKey, expires: performance.now() + 1_000 };
          return true;
        },
        consumeDashboardEditGesture: (action, resetKey) => {
          if (this.options.consumeDashboardEditGesture) {
            return this.isDashboardReadyForEdit(guest)
              && this.options.consumeDashboardEditGesture(action, resetKey) === true;
          }
          const gesture = this.pendingDashboardEditGesture;
          this.pendingDashboardEditGesture = null;
          return gesture !== null
            && gesture.action === action
            && performance.now() <= gesture.expires
            && gesture.resetKey === resetKey
            && this.isDashboardReadyForEdit(guest)
            && this.options.dashboardDocumentState?.()?.dashboardLayoutResetKey === resetKey;
        },
        get onDashboardLayoutChange() { return controller.options.onDashboardLayoutChange; },
        get onDashboardTabLabels() { return controller.options.onDashboardTabLabels; },
        get onDashboardSourceInspection() { return controller.options.onDashboardSourceInspection; },
        get onDashboardView() { return controller.options.onDashboardView; },
        securityViolation: payload => this.options.securityViolation(payload),
        });
      };
      // tD passes no generic activity assertion: ready, height and state also
      // belong to retained documents. Each interaction has its native gate.
      let api: VisualizationSandboxApi;
      if (prepared !== null) {
        ({ api } = await prepared.activate({ container: this.container, hostApiHandlers: handlers, signal }));
      } else {
        const identity = await options.desktop.prepare({ sandboxId: runtimeSandboxId, initId: crypto.randomUUID(),
          scopeId: this.documentScopeId, locale: options.locale });
        if (this.isDisposed || signal.aborted || this.guest !== guest) {
          await this.releaseIdentity(guest.desktop, identity.id); return;
        }
        element.setAttribute("partition", identity.partition);
        const connecting = connectVisualizationSandbox({ element, identity, handlers: handlers(identity), signal });
        this.container.appendChild(element);
        api = await connecting;
      }
      if (signal.aborted || this.guest !== guest) return;
      guest.api = api;
      const state = await readInitialVisualizationWidgetState(options.owner, options.stateIdentity.path, signal);
      if (signal.aborted || this.guest !== guest) return;
      this.measure(); await this.sync(guest);
      for await (const event of api.runWidgetCode(ordinaryVisualizationRunPayload({ fragment: options.fragment,
        width: this.snapshot.width, locale: options.locale, theme: this.options.theme,
        styleVariables: this.options.styleVariables, allowInteractions: options.allowInteractions,
        canExpand: this.canExpand, variant: this.options.variant,
        widgetId: canonicalVisualizationPath(options.stateIdentity.path), widgetState: state,
        downloadCapability: capability }))) {
        if (signal.aborted || this.guest !== guest) return;
        if (environmentReady.safeParse(event).success) {
          guest.environmentReady = true;
          this.completeReadyIfPainted(guest);
          this.syncGuestLifecycle(guest);
        }
        const complete = runComplete.safeParse(event);
        if (complete.success && complete.data.wasFatalError) this.fail(guest, Error("Inline visualization failed while running"));
      }
      if (!signal.aborted && !guest.environmentReady) this.fail(guest, Error("Inline visualization failed before rendering"));
    } catch (error) {
      if (signal.aborted || this.isDisposed || this.guest !== guest) return;
      if (
        guest.api === null
        && canRetry
        && (guest.prepared !== null || (error instanceof Error && error.name === "TimeoutError"))
      ) {
        this.options.diagnostic("visualization_sandbox.init_retry", error);
        this.closeGuest(guest);
        await this.render(this.retryId(runtimeSandboxId), false, false);
        return;
      }
      this.fail(guest, error);
    }
  }
  private retryId(sandboxId: string) {
    return `visualization-${visualizationScopeHash(`${sandboxId}:retry`)}`;
  }
  private releaseIdentity(desktop: VisualizationDesktopService, id: string) {
    return desktop.release(id).catch(error => this.options.diagnostic("visualization_sandbox.release_failed", error));
  }
  private closeGuest(guest = this.guest) {
    if (guest === null) return;
    if (guest.dashboardPaintTimer !== null) {
      clearTimeout(guest.dashboardPaintTimer);
      guest.dashboardPaintTimer = null;
    }
    guest.waitingForDashboardPaint = false;
    if (this.guest === guest) {
      this.guest = null;
      this.pendingDashboardEditGesture = null;
    }
    if (guest.prepared !== null) {
      guest.lifetime.abort(); guest.prepared.dispose(); this.confirmation.cancel();
      guest.api = null; guest.element = null; guest.identity = null;
      return;
    }
    const api = guest.api; guest.api = null;
    if (api !== null) void api.requestMcpAppsResourceTeardown({ timeoutMs: 500 })
      .catch(error => this.options.diagnostic("visualization_sandbox.teardown_failed", error));
    guest.lifetime.abort();
    this.confirmation.cancel();
    guest.element?.removeAttribute("src"); guest.element?.remove(); guest.element?.destroy?.(); guest.element = null;
    const identity = guest.identity; guest.identity = null;
    if (identity !== null) void this.releaseIdentity(guest.desktop, identity.id);
  }
  dispose() {
    if (this.isDisposed) return;
    this.pendingDashboardEditGesture = null;
    this.interactionSaveVersion += 1;
    this.closeGuest(); this.lifetime.abort();
    this.observer?.disconnect(); this.container.remove();
  }
}
