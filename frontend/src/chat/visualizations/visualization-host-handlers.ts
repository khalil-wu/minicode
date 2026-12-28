import { z } from "zod";
import type { VisualizationHostHandlers, VisualizationSandboxIdentity } from "./visualization-message-channel";
import { visualizationFollowUpCanceledMessage } from "./visualization-confirmation";
import { loadVisualizationState, saveVisualizationState, type VisualizationJson,
  type VisualizationDisplayOwner, type VisualizationWidgetState } from "./visualization-service";

export const visualizationHeight = z.number().nonnegative().transform(value => Math.min(Math.ceil(value), 10_000));
const heightPayload = z.object({ height: visualizationHeight, width: z.number().nonnegative() });
const externalPayload = z.object({ href: z.url({ protocol: /^(https|codex|codex-dev)$/ }),
  openMode: z.enum(["tab", "popup"]).optional() });
const downloadPayload = z.object({ blob: z.instanceof(Blob), capability: z.string(), name: z.string().trim().min(1).max(255) });
export const visualizationFollowUpContext = z.record(z.string(), z.json())
  .refine(value => JSON.stringify(value, null, 2).length <= 32_768);
export type VisualizationFollowUpContext = z.infer<typeof visualizationFollowUpContext>;
const followUpPayload = z.object({ context: visualizationFollowUpContext.optional(), isVisible: z.boolean().optional(),
  prompt: z.string().trim().min(1), title: z.string().trim().min(1).max(250).optional() }).strip();
export const visualizationSelectedVariantSchema = z.object({
  carousel: z.number().int().nonnegative().max(31),
  label: z.string().max(256).optional(),
  variant: z.string().min(1).max(256),
}).strict();
export const visualizationVariantsMessageSchema = z.object({
  type: z.literal("variants"),
  selectedVariants: z.array(visualizationSelectedVariantSchema).max(32),
}).strict();
export type VisualizationSelectedVariant = z.infer<typeof visualizationSelectedVariantSchema>;
export type VisualizationVariantsMessage = z.infer<typeof visualizationVariantsMessageSchema>;

/** Upstream webview.asar 808062 (j7Qr), 66629 (N4jN), & 881902 (rQ/rJ) dashboard host schemas. */
const dashboardIdentifierSchema = z.string().min(1).max(256);
const dashboardSourceIdSchema = z.string().min(1).max(64);
const dashboardTitleSchema = z.string().max(256);
const dashboardDescriptionSchema = z.string().max(512);

export const dashboardEditGestureSchema = z.strictObject({
  capability: z.string(),
  action: z.enum(["layout", "controls"]),
  resetKey: z.string(),
});
export type DashboardEditGesture = z.infer<typeof dashboardEditGestureSchema>;

export const dashboardSourceNamesSchema = z.strictObject({
  names: z.array(dashboardSourceIdSchema).max(256),
});
export type DashboardSourceNames = z.infer<typeof dashboardSourceNamesSchema>;

export interface DashboardViewProgress {
  useful: unknown;
  sources: unknown;
}

export interface DashboardSourcesController {
  getDashboardViewProgress: (names: string[]) => DashboardViewProgress | null | undefined;
  setDashboardDemand?: (names: string[]) => void;
  requestDashboardRefresh?: (name: string) => boolean;
}

/** Upstream webview.asar 881902 (rG, rH, rX) & 66629 (N4jN: u, h) schemas. */
export const dashboardCopyImageSchema = z.strictObject({
  capability: z.string(),
  blob: z.instanceof(Blob).refine(blob => blob.type === "image/png" && blob.size > 0 && blob.size <= 0x1000000),
});
export type DashboardCopyImage = z.infer<typeof dashboardCopyImageSchema>;

export const dashboardTextEditsSchema = z.looseObject({
  capability: z.string(),
  session: z.uuid(),
  load: z.literal(true).optional(),
});
export type DashboardTextEdits = z.infer<typeof dashboardTextEditsSchema>;

export const dashboardRefreshSchema = z.strictObject({
  name: dashboardSourceIdSchema,
});
export type DashboardRefresh = z.infer<typeof dashboardRefreshSchema>;

export const dashboardSourceLineageSchema = z.strictObject({
  nodes: z.array(z.strictObject({
    id: dashboardIdentifierSchema,
    title: dashboardTitleSchema,
    kind: z.enum(["table", "metrics"]),
    inputs: z.array(dashboardIdentifierSchema).max(256),
  })).max(256),
  blocks: z.array(z.strictObject({
    id: dashboardIdentifierSchema,
    node: dashboardIdentifierSchema,
    field: dashboardIdentifierSchema.optional(),
  })).max(256),
});

const dashboardSourcesKeySchema = z.number().int().positive();
export const dashboardSourcesGuestActionSchema = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("load"), key: dashboardSourcesKeySchema, asset: z.literal("highlighter").optional() }),
  z.strictObject({ action: z.literal("ready"), key: dashboardSourcesKeySchema, lineage: dashboardSourceLineageSchema.optional().catch(undefined) }),
  z.strictObject({ action: z.literal("failed"), key: dashboardSourcesKeySchema }),
  z.strictObject({ action: z.literal("sources"), back: z.literal(true).optional(), key: dashboardSourcesKeySchema, lineage: dashboardSourceLineageSchema.optional().catch(undefined) }),
  z.strictObject({ action: z.literal("editBlock"), key: dashboardSourcesKeySchema }),
  z.strictObject({ action: z.literal("close"), key: dashboardSourcesKeySchema, infoBlockId: dashboardIdentifierSchema.optional(), focusVisible: z.boolean().optional() }),
  z.strictObject({ action: z.literal("selectBlock"), key: dashboardSourcesKeySchema, id: dashboardIdentifierSchema.nullable() }),
  z.strictObject({ action: z.literal("resize"), key: dashboardSourcesKeySchema, width: z.number().positive() }),
  z.strictObject({ action: z.literal("selectQuery"), key: dashboardSourcesKeySchema, name: dashboardSourceIdSchema.nullable(), lineage: dashboardSourceLineageSchema.optional().catch(undefined) }),
  z.strictObject({ action: z.literal("refresh"), key: dashboardSourcesKeySchema, name: dashboardSourceIdSchema, openTask: z.literal(true).optional() }),
]);
export type DashboardSourcesGuestAction = z.infer<typeof dashboardSourcesGuestActionSchema>;

export const dashboardLayoutItemSchema = z.strictObject({
  id: z.string().min(1),
  row: z.number().int().nonnegative(),
  span: z.number().int().min(1).max(12),
  height: z.number().int().min(0).max(792).multipleOf(24),
});
export const dashboardLayoutSchema = z.array(dashboardLayoutItemSchema).refine(
  layout => new TextEncoder().encode(JSON.stringify(layout)).byteLength <= 16_384,
);
export const dashboardLayoutChangeSchema = z.strictObject({
  resetKey: z.string(),
  layout: dashboardLayoutSchema,
});
export type DashboardLayoutItem = z.infer<typeof dashboardLayoutItemSchema>;
export type DashboardLayoutChange = z.infer<typeof dashboardLayoutChangeSchema>;

export const dashboardSourceTabLabelSchema = z.strictObject({
  value: dashboardIdentifierSchema,
  label: dashboardIdentifierSchema,
});
export const dashboardSourceTabLabelsSchema = z.strictObject({
  labels: z.array(dashboardSourceTabLabelSchema).max(128),
});
export type DashboardSourceTabLabel = z.infer<typeof dashboardSourceTabLabelSchema>;
export type DashboardSourceTabLabels = z.infer<typeof dashboardSourceTabLabelsSchema>;

export const dashboardSourceInspectionSchema = z.strictObject({
  selection: z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("all") }),
    z.strictObject({
      kind: z.literal("block"),
      id: dashboardIdentifierSchema,
      refresh: z.union([
        z.literal(true),
        z.literal("failed"),
        z.strictObject({
          retrieve: dashboardSourceIdSchema,
          revision: z.number().int().positive(),
        }),
        z.literal("access"),
        z.literal("shared"),
      ]).optional(),
    }),
    z.strictObject({
      kind: z.literal("source"),
      id: dashboardSourceIdSchema,
      requestAccess: z.literal(true).optional(),
      checkAccess: z.literal(true).optional(),
    }),
  ]),
  blocks: z.array(z.strictObject({
    id: dashboardIdentifierSchema,
    title: dashboardTitleSchema,
    description: dashboardDescriptionSchema.optional(),
    sources: z.array(dashboardSourceIdSchema).max(256),
  })).max(128),
  metadata: z.array(z.strictObject({
    name: dashboardSourceIdSchema,
    title: dashboardTitleSchema.optional(),
    description: dashboardDescriptionSchema.optional(),
    entity: dashboardTitleSchema.optional(),
    rows: dashboardSourceIdSchema.optional(),
  })).max(256).optional(),
});
export type DashboardSourceInspection = z.infer<typeof dashboardSourceInspectionSchema>;

export interface DashboardSandboxDocumentState {
  dashboardVisible?: boolean;
  dashboardAnnotateMode?: boolean;
  dashboardEditMode?: boolean;
  dashboardLayoutResetKey?: string;
  dashboardSourcePanel?: boolean;
  dashboardSourcesOpen?: boolean;
  dashboardSourcesKey?: number;
  dashboardSourcesOpenKey?: number;
  dashboardTextSession?: string;
}

const hoverPayload = z.object({ isHovering: z.boolean(), pointerType: z.literal("touch").optional(),
  target: z.object({ selector: z.string().min(1).max(1024),
    tagName: z.string().regex(/^[a-z][a-z0-9-]{0,63}$/), label: z.string().max(160).optional() }).optional(),
  eventTime: z.number().nonnegative().max(Number.MAX_SAFE_INTEGER) });
export type VisualizationHoverPayload = z.infer<typeof hoverPayload>;
const unavailable = () => Promise.reject(Error("Inline visualizations cannot call tools"));

/** Native qY initializes the confirmation editor with the actual context. */
export const visualizationFollowUpPrompt = (prompt: string, context?: VisualizationFollowUpContext) =>
  context == null ? prompt : `${prompt}\n\nCurrent widget context (JSON):\n${JSON.stringify(context, null, 2)}`;

export interface VisualizationHostContext {
  identity: VisualizationSandboxIdentity;
  owner: VisualizationDisplayOwner;
  statePath: string;
  widgetId: string;
  downloadCapability: string;
  signal: AbortSignal;
  allowInteractions: () => boolean;
  active: () => boolean;
  hasFollowUpTarget: () => boolean;
  consumeNativeGesture: () => Promise<boolean>;
  heightMeasured: (height: number, width: number | null) => void;
  documentReady: () => void;
  reportError: (error: unknown) => void;
  reportWarning?: (warning: unknown) => void;
  requestDisplayMode: (mode: "inline" | "fullscreen") => { mode: "inline" | "fullscreen" };
  openExternal: (href: string) => void;
  download: (blob: Blob, name: string) => Promise<void>;
  /** This opens the actual prompt/context confirmation flow and returns its edited prompt. */
  confirmFollowUp: (request: { prompt: string; context?: VisualizationFollowUpContext; title?: string }, signal: AbortSignal) => Promise<string>;
  sendFollowUp: (request: { prompt: string; title?: string; untrustedAppMessage: {
    source: "visualization"; sourceId: string; text: string; structuredContent?: VisualizationFollowUpContext;
  } }, signal: AbortSignal) => Promise<void>;
  inputMethod: (method: "keyboard-navigation" | "keyboard" | "pointer") => void;
  clicked: (payload: { widgetControl?: true; isInteractive: boolean }) => void;
  hover: (payload: VisualizationHoverPayload) => void;
  previewKey: (key: "ArrowLeft" | "ArrowRight" | "Escape") => void;
  annotations?: (payload: unknown) => Promise<unknown>;
  dashboardDocumentState?: () => DashboardSandboxDocumentState | undefined;
  isDashboardReady?: () => boolean;
  dashboardBindings?: Readonly<Record<string, unknown>>;
  dashboardSources?: DashboardSourcesController;
  dashboardVersionQueries?: boolean;
  dashboardPainted?: () => void;
  copyDashboardChart?: (bytes: Uint8Array) => Promise<boolean>;
  notifyImageCopied?: () => void;
  loadDashboardTextAssets?: () => Promise<unknown>;
  onDashboardTextEdits?: (payload: Omit<DashboardTextEdits, "capability">) => boolean;
  loadDashboardSourcesAsset?: (asset?: "highlighter") => Promise<unknown>;
  onDashboardSourcesGuestAction?: (action: DashboardSourcesGuestAction) => boolean;
  recordDashboardEditGesture?: (action: "layout" | "controls", resetKey: string) => boolean;
  consumeDashboardEditGesture?: (action: "layout" | "controls", resetKey: string) => boolean;
  onDashboardLayoutChange?: (layout: DashboardLayoutItem[]) => boolean;
  onDashboardTabLabels?: (labels: DashboardSourceTabLabel[]) => void;
  onDashboardSourceInspection?: (inspection: DashboardSourceInspection) => void;
  onDashboardView?: (progress: DashboardViewProgress) => void;
  securityViolation: (payload: unknown) => void;
}

export function createVisualizationHostHandlers(context: VisualizationHostContext): VisualizationHostHandlers {
  let measuredByDocument = false;
  let confirming = false;
  const active = () => context.active() && !context.signal.aborted;
  const interact = () => active() && context.allowInteractions();
  return {
    callMcp: unavailable,
    callTool: async (name, arguments_) => {
      if (name === "__codex_inline_visualization_ready__") { context.documentReady(); return {}; }
      if (name === "__codex_inline_visualization_height__") {
        const result = heightPayload.safeParse(arguments_);
        if (!result.success) return unavailable();
        measuredByDocument = true; context.heightMeasured(result.data.height, result.data.width); return {};
      }
      if (name === "__codex_inline_visualization_error__") {
        if (arguments_ && typeof arguments_ === "object"
          && ((arguments_ as { severity?: unknown }).severity === "warning"
            || (arguments_ as { fatal?: unknown }).fatal === false)) {
          context.reportWarning?.(arguments_);
        } else {
          context.reportError(arguments_);
        }
        return {};
      }
      if (name === "__codex_inline_visualization_warning__") {
        context.reportWarning?.(arguments_);
        return {};
      }
      if (name === "__codex_inline_visualization_download__") {
        const result = downloadPayload.safeParse(arguments_);
        if (!interact() || !result.success || result.data.capability !== context.downloadCapability
          || !await context.consumeNativeGesture() || !active()) return unavailable();
        await context.download(result.data.blob, result.data.name); return undefined;
      }
      if (name === "__codex_visualization_annotations__") {
        if (context.signal.aborted) return unavailable();
        if (arguments_ && typeof arguments_ === "object"
          && (arguments_ as { type?: unknown }).type === "variants") {
          const parsed = visualizationVariantsMessageSchema.safeParse(arguments_);
          if (!parsed.success) return unavailable();
          return context.annotations?.(parsed.data) ?? unavailable();
        }
        return context.annotations?.(arguments_) ?? unavailable();
      }
      if (name === "__codex_inline_visualization_input__") {
        const payload = z.object({ method: z.enum(["keyboard-navigation", "keyboard", "pointer"]) }).parse(arguments_);
        if (interact()) context.inputMethod(payload.method); return {};
      }
      if (name === "__codex_inline_visualization_click__") {
        const payload = z.object({ widgetControl: z.literal(true).optional(), isInteractive: z.boolean() }).parse(arguments_);
        if (interact()) context.clicked(payload); return {};
      }
      if (name === "__codex_inline_visualization_hover__") {
        const payload = hoverPayload.safeParse(arguments_);
        if (!active() || !payload.success) return unavailable();
        context.hover(payload.data); return {};
      }
      if (name === "__codex_inline_visualization_preview_key__") {
        const payload = z.object({ key: z.enum(["ArrowLeft", "ArrowRight", "Escape"]) }).safeParse(arguments_);
        if (payload.success && active()) context.previewKey(payload.data.key); return {};
      }
      if (name === "__codex_dashboard_painted__") {
        context.dashboardPainted?.();
        return {};
      }
      if (name === "__codex_dashboard_edit_gesture__") {
        const state = interact() && (context.isDashboardReady?.() ?? true)
          ? context.dashboardDocumentState?.()
          : undefined;
        const parsed = dashboardEditGestureSchema.safeParse(arguments_);
        if (state?.dashboardVisible === true
          && state.dashboardAnnotateMode !== true
          && state.dashboardEditMode === true
          && parsed.success
          && parsed.data.capability === context.downloadCapability
          && parsed.data.resetKey === state.dashboardLayoutResetKey
          && context.recordDashboardEditGesture?.(parsed.data.action, parsed.data.resetKey) === true) {
          return {};
        }
        return unavailable();
      }
      if (name === "__codex_dashboard_copy_image__") {
        const canCopy = () => {
          const state = interact() && (context.isDashboardReady?.() ?? true)
            ? context.dashboardDocumentState?.()
            : undefined;
          return state?.dashboardVisible === true && state.dashboardAnnotateMode !== true;
        };
        const parsed = dashboardCopyImageSchema.safeParse(arguments_);
        if (!parsed.success || parsed.data.capability !== context.downloadCapability || !canCopy()) {
          return unavailable();
        }
        const { blob } = parsed.data;
        let copied = false;
        try {
          if (context.copyDashboardChart != null) {
            const bytes = new Uint8Array(await blob.arrayBuffer());
            copied = canCopy() && await context.copyDashboardChart(bytes) === true;
          } else if (await context.consumeNativeGesture().catch(() => false) === true && canCopy()) {
            if (typeof ClipboardItem === "undefined" || !navigator.clipboard?.write) {
              return { structuredContent: { copied: false }, content: [] };
            }
            await navigator.clipboard.write([new ClipboardItem({ "image/png": blob })]);
            copied = true;
          }
        } catch {
          return { structuredContent: { copied: false }, content: [] };
        }
        if (copied) {
          context.notifyImageCopied?.();
          return { structuredContent: { copied: true }, content: [] };
        }
        return unavailable();
      }
      if (name === "__codex_dashboard_sources__") {
        const parsed = dashboardSourcesGuestActionSchema.safeParse(arguments_);
        if (!parsed.success) return unavailable();
        const data = parsed.data;
        const getEditState = () => interact() && (context.isDashboardReady?.() ?? true)
          ? context.dashboardDocumentState?.()
          : undefined;
        if (data.action === "editBlock") {
          const state = getEditState();
          if (state?.dashboardVisible === true
            && state.dashboardAnnotateMode !== true
            && state.dashboardEditMode === true
            && state.dashboardSourcesOpen === true
            && state.dashboardSourcesOpenKey === data.key
            && context.onDashboardSourcesGuestAction?.(data) === true) {
            return {};
          }
          return unavailable();
        }
        const getSourcesHandler = (key: number) => {
          const state = interact() && (context.isDashboardReady?.() ?? true)
            ? context.dashboardDocumentState?.()
            : undefined;
          return state?.dashboardVisible === true
            && state.dashboardSourcePanel === true
            && state.dashboardSourcesOpen === true
            && state.dashboardSourcesKey === key
            && state.dashboardAnnotateMode !== true
            ? context.onDashboardSourcesGuestAction
            : undefined;
        };
        const handler = getSourcesHandler(data.key);
        if (handler == null) return unavailable();
        if (data.action === "load") {
          if (context.loadDashboardSourcesAsset == null) return unavailable();
          const asset = await context.loadDashboardSourcesAsset(data.asset);
          return getSourcesHandler(data.key)?.(data) === true
            ? { structuredContent: asset, content: [] }
            : unavailable();
        }
        if (data.action === "ready") {
          await new Promise<void>(resolve => {
            if (typeof requestAnimationFrame === "function") {
              requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
            } else {
              resolve();
            }
          });
          return getSourcesHandler(data.key)?.(data) === true ? {} : unavailable();
        }
        if (data.action === "refresh") {
          const gesture = await context.consumeNativeGesture().catch(() => false);
          return gesture === true && getSourcesHandler(data.key)?.(data) === true ? {} : unavailable();
        }
        return handler(data) === true ? {} : unavailable();
      }
      if (name === "__codex_dashboard_source_demand__" || name === "__codex_dashboard_view__" || name === "__codex_dashboard_refresh__") {
        const allowVersionQueries = name === "__codex_dashboard_source_demand__" && context.dashboardVersionQueries === true;
        const canAccess = interact() || (active() && allowVersionQueries);
        const state = canAccess && (context.isDashboardReady?.() ?? true)
          ? context.dashboardDocumentState?.()
          : undefined;
        const bindings = context.dashboardBindings;
        const sources = context.dashboardSources;
        if (state?.dashboardVisible !== true || bindings == null || sources == null) {
          return unavailable();
        }
        if (name === "__codex_dashboard_refresh__") {
          if (sources.requestDashboardRefresh == null) return unavailable();
          const parsed = dashboardRefreshSchema.safeParse(arguments_);
          if (!parsed.success) return unavailable();
          return { structuredContent: { requested: sources.requestDashboardRefresh(parsed.data.name) }, content: [] };
        }
        const parsed = dashboardSourceNamesSchema.safeParse(arguments_);
        if (!parsed.success || !parsed.data.names.every(sourceName => Object.hasOwn(bindings, sourceName))) {
          return unavailable();
        }
        if (name === "__codex_dashboard_view__") {
          const onView = context.onDashboardView;
          if (onView == null) return unavailable();
          const progress = sources.getDashboardViewProgress(parsed.data.names);
          if (progress == null) return unavailable();
          onView(progress);
          return { structuredContent: { useful: progress.useful, sources: progress.sources }, content: [] };
        }
        if (sources.setDashboardDemand == null) return unavailable();
        sources.setDashboardDemand(parsed.data.names);
        return {};
      }
      if (name === "__codex_dashboard_text_edits__") {
        const parsed = dashboardTextEditsSchema.safeParse(arguments_);
        if (!parsed.success) return unavailable();
        const canTextEdit = (payload: DashboardTextEdits) => {
          const state = interact() && (context.isDashboardReady?.() ?? true)
            ? context.dashboardDocumentState?.()
            : undefined;
          const { capability, ...rest } = payload;
          return state?.dashboardVisible === true
            && state.dashboardAnnotateMode !== true
            && state.dashboardEditMode === true
            && capability === context.downloadCapability
            && state.dashboardTextSession === rest.session
            && context.onDashboardTextEdits != null
            && (rest.load === true || context.onDashboardTextEdits(rest) === true);
        };
        if (!canTextEdit(parsed.data)) return unavailable();
        if (parsed.data.load === true) {
          if (context.loadDashboardTextAssets == null) return unavailable();
          const assets = await context.loadDashboardTextAssets();
          return canTextEdit(parsed.data) ? { structuredContent: assets, content: [] } : unavailable();
        }
        return {};
      }
      if (name === "__codex_dashboard_layout_change__") {
        const state = interact() && (context.isDashboardReady?.() ?? true)
          ? context.dashboardDocumentState?.()
          : undefined;
        const parsed = dashboardLayoutChangeSchema.safeParse(arguments_);
        if (state?.dashboardVisible === true
          && state.dashboardAnnotateMode !== true
          && state.dashboardEditMode === true
          && parsed.success
          && parsed.data.resetKey === state.dashboardLayoutResetKey
          && context.consumeDashboardEditGesture?.("layout", parsed.data.resetKey) === true
          && context.onDashboardLayoutChange?.(parsed.data.layout) === true) {
          return {};
        }
        return unavailable();
      }
      if (name === "__codex_dashboard_source_tab_labels__") {
        const state = interact() ? context.dashboardDocumentState?.() : undefined;
        const parsed = dashboardSourceTabLabelsSchema.safeParse(arguments_);
        if (state?.dashboardVisible === true
          && state.dashboardSourcesOpen === true
          && context.onDashboardTabLabels != null
          && parsed.success) {
          context.onDashboardTabLabels(parsed.data.labels);
          return {};
        }
        return unavailable();
      }
      if (name === "__codex_dashboard_source_inspection__") {
        const getHandler = () => {
          const state = interact() ? context.dashboardDocumentState?.() : undefined;
          return state?.dashboardSourcePanel === true
            && state.dashboardVisible === true
            && state.dashboardAnnotateMode !== true
            ? context.onDashboardSourceInspection
            : undefined;
        };
        if (getHandler() == null) return unavailable();
        const parsed = dashboardSourceInspectionSchema.safeParse(arguments_);
        if (!parsed.success || await context.consumeNativeGesture().catch(() => false) !== true) {
          return unavailable();
        }
        const handler = getHandler();
        if (handler == null) return unavailable();
        handler(parsed.data);
        return {};
      }
      return unavailable();
    },
    notifyBackgroundColor: () => {},
    notifyEnvironmentError: error => context.reportError(error),
    notifyIntrinsicHeight: value => {
      if (measuredByDocument) return;
      const result = visualizationHeight.safeParse(value);
      if (result.success) context.heightMeasured(result.data, null);
    },
    notifyIntrinsicWidth: () => {}, notifyNavigation: () => {},
    notifySecurityPolicyViolation: payload => context.securityViolation(payload),
    openExternal: payload => {
      const result = externalPayload.safeParse(payload);
      if (!interact() || !result.success) return;
      const url = new URL(result.data.href);
      const pairs = url.search.slice(1).split("&");
      const withoutTracking = pairs.filter(pair => new URLSearchParams(pair).keys().next().value?.toLowerCase() !== "utm_source");
      if (withoutTracking.length !== pairs.length) url.search = withoutTracking.join("&");
      // tD acknowledges this notification synchronously. A rejected native
      // gesture only prevents navigation; download keeps its own rejection.
      void context.consumeNativeGesture().catch(() => false).then(gesture => {
        if (gesture && active()) context.openExternal(url.href);
      });
    },
    requestDisplayMode: payload => context.requestDisplayMode(
      z.object({ mode: z.enum(["inline", "fullscreen"]) }).parse(payload).mode),
    sendFollowUpMessage: async payload => {
      if (!active()) return;
      if (!interact() || !context.hasFollowUpTarget()) return unavailable();
      const result = followUpPayload.safeParse(payload);
      if (!result.success) throw Object.assign(Error("Invalid follow-up message"), { code: -32602 });
      const request = result.data;
      // tD's built-in tK.send path requires actual native gesture evidence.
      // A rejected gesture request opens the same editable confirmation flow.
      const gesture = await context.consumeNativeGesture().catch(() => false);
      if (!active()) return;
      let prompt = request.prompt;
      if (!gesture) {
        if (confirming) throw Object.assign(Error("A follow-up message is already awaiting confirmation"), { code: -32000 });
        confirming = true;
        try {
          prompt = await context.confirmFollowUp(request, context.signal);
        } catch (error) {
          if (error instanceof Error && error.message === visualizationFollowUpCanceledMessage) return;
          throw error;
        } finally { confirming = false; }
      }
      if (!active()) return;
      await context.sendFollowUp({ prompt, title: request.title, untrustedAppMessage: {
        source: "visualization", sourceId: context.identity.sandboxId, text: prompt,
        ...(gesture ? { structuredContent: request.context } : {}),
      } }, context.signal);
    },
    sendInstrument: () => {},
    updateWidgetState: async (widgetId, state) => {
      if (context.signal.aborted || !context.allowInteractions() || widgetId !== context.widgetId) {
        return { ok: false, retryable: false };
      }
      const result = await saveVisualizationState(context.owner, context.statePath, state, context.signal);
      return result.ok ? undefined : { ok: false, code: result.reason, retryable: false };
    },
  };
}

export const readInitialVisualizationWidgetState = (
  owner: VisualizationDisplayOwner, path: string, signal: AbortSignal,
): Promise<VisualizationWidgetState | null> => loadVisualizationState(owner, path, signal);
