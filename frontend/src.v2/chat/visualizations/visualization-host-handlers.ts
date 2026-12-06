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
