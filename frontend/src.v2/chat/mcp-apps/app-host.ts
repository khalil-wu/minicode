import { AppBridge, type McpUiHostContext, type McpUiResourceCsp, type McpUiStyles } from "@modelcontextprotocol/ext-apps/app-bridge";
import { parseJSONRPCMessage, type JSONRPCMessage, type ListToolsResult, type Transport } from "@modelcontextprotocol/client";
import { z } from "zod/v4";
import { apiBase, authHeaders, fetchWithTimeout } from "../../protocol/api";
import type { McpAppReceipt } from "../../protocol/mcp-app-types";

export interface McpAppHostResource {
  uri: string;
  writable: boolean;
  subscribable: boolean;
}

export interface McpAppView {
  viewId: string;
  frameUrl: string;
  frameOrigin: string;
  mimeType: string;
  prefersBorder: boolean;
  readOnly: boolean;
  csp: McpUiResourceCsp;
  hostResource?: McpAppHostResource | null;
  toolInput: Record<string, unknown>;
  toolResult: Parameters<AppBridge["sendToolResult"]>[0];
  toolDefinition: NonNullable<McpUiHostContext["toolInfo"]>["tool"];
  widgetState: unknown;
}

export interface McpAppNotificationEvent {
  method: string;
  params?: Record<string, unknown>;
}

export function connectAppEventStream(
  appId: string,
  conversationId: string,
  viewId: string,
  onNotification: (notification: McpAppNotificationEvent) => void,
): () => void {
  const controller = new AbortController();
  const query = new URLSearchParams({
    conversation_id: conversationId,
    view_id: viewId,
  });
  const url = `${apiBase()}/api/mcp/apps/${encodeURIComponent(appId)}/events?${query.toString()}`;
  void (async () => {
    try {
      const response = await fetch(url, {
        method: "GET",
        headers: authHeaders({ Accept: "text/event-stream" }),
        signal: controller.signal,
      });
      if (!response.ok || !response.body) return;
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      while (!controller.signal.aborted) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, "\n");
        let boundary = buffer.indexOf("\n\n");
        while (boundary !== -1) {
          const frame = buffer.slice(0, boundary);
          buffer = buffer.slice(boundary + 2);
          const dataLines: string[] = [];
          for (const rawLine of frame.split("\n")) {
            if (rawLine.startsWith("data:")) {
              dataLines.push(rawLine.slice(5).trimStart());
            }
          }
          if (dataLines.length > 0) {
            try {
              const parsed = JSON.parse(dataLines.join("\n")) as {
                method?: unknown;
                params?: unknown;
              };
              if (typeof parsed.method === "string") {
                onNotification({
                  method: parsed.method,
                  params: parsed.params && typeof parsed.params === "object"
                    ? parsed.params as Record<string, unknown>
                    : undefined,
                });
              }
            } catch {
              // Ignore malformed SSE payload frames.
            }
          }
          boundary = buffer.indexOf("\n\n");
        }
      }
    } catch {
      // Aborted or disconnected cleanly.
    }
  })();
  return () => {
    controller.abort();
  };
}

export async function appHostRequest<T>(appId: string, operation: "open" | "request" | "close", body: object): Promise<T> {
  const response = await fetchWithTimeout(`${apiBase()}/api/mcp/apps/${encodeURIComponent(appId)}/${operation}`, {
    method: "POST", headers: authHeaders({ "Content-Type": "application/json" }), body: JSON.stringify(body),
  }, { timeoutMs: 30_000 });
  if (!response.ok) {
    const error = await response.json();
    throw new Error(error.detail?.message || `MCP App request returned HTTP ${response.status}`);
  }
  return await response.json() as T;
}

/** The frame's Window and its exact isolated origin jointly own this channel. */
export class AppFrameTransport implements Transport {
  onmessage?: (message: JSONRPCMessage) => void;
  onclose?: () => void;
  onerror?: (error: Error) => void;
  constructor(private frame: HTMLIFrameElement, private origin: string) {}
  private receive = (event: MessageEvent) => {
    if (event.source !== this.frame.contentWindow || event.origin !== this.origin) return;
    try { this.onmessage?.(parseJSONRPCMessage(event.data)); }
    catch (error) { this.onerror?.(error as Error); }
  };
  async start() { window.addEventListener("message", this.receive); }
  async send(message: JSONRPCMessage) { this.frame.contentWindow!.postMessage(message, this.origin); }
  async close() { window.removeEventListener("message", this.receive); this.onclose?.(); }
}

export interface McpAppWebview extends HTMLElement {
  src: string;
  send(channel: string, message: JSONRPCMessage): void;
}

/** Only the dedicated guest's preload can emit this channel. */
export class AppWebviewTransport implements Transport {
  onmessage?: (message: JSONRPCMessage) => void;
  onclose?: () => void;
  onerror?: (error: Error) => void;
  private ready: Promise<void>;
  private didLoad: () => void;
  constructor(private frame: McpAppWebview) {
    let resolveReady!: () => void;
    this.ready = new Promise(resolve => { resolveReady = resolve; });
    this.didLoad = resolveReady;
  }
  private receive = (event: Event) => {
    const message = event as Event & { channel: string; args: unknown[] };
    if (message.channel !== "minicode:mcpApp:message") return;
    try { this.onmessage?.(parseJSONRPCMessage(message.args[0])); }
    catch (error) { this.onerror?.(error as Error); }
  };
  async start() {
    this.frame.addEventListener("ipc-message", this.receive);
    this.frame.addEventListener("dom-ready", this.didLoad, { once: true });
  }
  async send(message: JSONRPCMessage) {
    await this.ready;
    this.frame.send("minicode:mcpApp:message", message);
  }
  async close() {
    this.frame.removeEventListener("ipc-message", this.receive);
    this.frame.removeEventListener("dom-ready", this.didLoad);
    this.onclose?.();
  }
}

export function appHostContext(view: McpAppView, container: HTMLElement, fullscreen: boolean): McpUiHostContext {
  const style = getComputedStyle(document.documentElement);
  const rect = container.getBoundingClientRect();
  const width = Math.round(rect.width) || container.clientWidth;
  const height = Math.round(rect.height) || container.clientHeight;
  return {
    toolInfo: { tool: view.toolDefinition },
    theme: document.documentElement.dataset.theme === "light" ? "light" : "dark",
    locale: document.documentElement.lang || navigator.language,
    timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    platform: "desktop", userAgent: "MiniCode",
    displayMode: fullscreen ? "fullscreen" : "inline", availableDisplayModes: ["inline", "fullscreen"],
    containerDimensions: fullscreen ? { width, height }
      : { width, maxHeight: 600 },
    styles: { variables: {
      "--color-background-primary": style.getPropertyValue("--surface-base").trim(),
      "--color-background-secondary": style.getPropertyValue("--surface-panel").trim(),
      "--color-text-primary": style.getPropertyValue("--text-primary").trim(),
      "--color-text-secondary": style.getPropertyValue("--text-secondary").trim(),
      "--color-border-primary": style.getPropertyValue("--border-default").trim(),
      "--font-sans": style.getPropertyValue("--font-sans").trim() || style.fontFamily,
    } as McpUiStyles },
  };
}

export { moveAppContainer } from "./app-container";

const hostResourceWriteParamsSchema = z.object({
  uri: z.string().min(1),
  ifMatch: z.string().min(1).optional(),
  text: z.string().optional(),
  blob: z.string().optional(),
}).refine(
  value => (value.text !== undefined) !== (value.blob !== undefined),
  { message: "Expected exactly one of text or blob" },
);

const resourceSubscriptionParamsSchema = z.object({
  uri: z.string().min(1),
});

export function createAppBridge(app: McpAppReceipt, conversationId: string, view: McpAppView, context: McpUiHostContext) {
  const request = <T,>(method: string, params: object) => appHostRequest<T>(app.id, "request", {
    conversation_id: conversationId, view_id: view.viewId, method, params,
  });
  const hostResourceWritable = Boolean(view.hostResource?.writable && !view.readOnly);
  const hostResourceSubscribable = Boolean(view.hostResource?.subscribable);
  const experimental = hostResourceWritable ? { "openai/resource": { write: {} } } : undefined;
  const bridge = new AppBridge(null, { name: "MiniCode", version: "0.2.0" }, {
    openLinks: {}, downloadFile: {}, serverTools: {}, serverResources: {}, logging: {},
    updateModelContext: view.readOnly ? undefined : { text: {}, image: {}, resource: {}, resourceLink: {}, structuredContent: {} },
    message: view.readOnly ? undefined : { text: {} }, sandbox: { permissions: {}, csp: view.csp },
    ...(experimental ? { experimental } : {}),
  }, { hostContext: context });
  bridge.oncalltool = params => request("tools/call", params);
  bridge.setRequestHandler("tools/list", { params: z.object({ cursor: z.string().optional() }).optional() },
    params => request<ListToolsResult>("tools/list", params || {}));
  bridge.onreadresource = params => request("resources/read", params);
  bridge.onlistresources = params => request("resources/list", params || {});
  bridge.onlistresourcetemplates = params => request("resources/templates/list", params || {});
  if (hostResourceWritable) {
    bridge.setRequestHandler("openai/resources/write", { params: hostResourceWriteParamsSchema },
      params => request<Record<string, unknown>>("openai/resources/write", params));
  }
  if (hostResourceSubscribable) {
    let disconnectEvents: (() => void) | null = null;
    const subscribedUris = new Set<string>();
    const stopEvents = () => {
      if (disconnectEvents) {
        disconnectEvents();
        disconnectEvents = null;
      }
    };
    const ensureEvents = () => {
      if (disconnectEvents) return;
      disconnectEvents = connectAppEventStream(app.id, conversationId, view.viewId, notification => {
        if (notification.method !== "notifications/resources/updated") return;
        const uri = typeof notification.params?.uri === "string" ? notification.params.uri : "";
        if (!uri || !subscribedUris.has(uri)) return;
        void bridge.notification({ method: "notifications/resources/updated", params: { uri } }).catch(() => {});
      });
    };
    bridge.setRequestHandler("resources/subscribe", { params: resourceSubscriptionParamsSchema }, async params => {
      const result = await request<Record<string, unknown>>("resources/subscribe", params);
      subscribedUris.add(params.uri);
      ensureEvents();
      return result;
    });
    bridge.setRequestHandler("resources/unsubscribe", { params: resourceSubscriptionParamsSchema }, async params => {
      const result = await request<Record<string, unknown>>("resources/unsubscribe", params);
      subscribedUris.delete(params.uri);
      if (subscribedUris.size === 0) stopEvents();
      return result;
    });
    const originalClose = bridge.close.bind(bridge);
    bridge.close = async () => {
      subscribedUris.clear();
      stopEvents();
      await originalClose();
    };
  }
  bridge.onupdatemodelcontext = params => request("ui/update-model-context", params);
  bridge.setRequestHandler("ui/legacy/set-widget-state", { params: z.object({ state: z.unknown() }) },
    params => request<Record<string, unknown>>("ui/legacy/set-widget-state", params));
  return bridge;
}
