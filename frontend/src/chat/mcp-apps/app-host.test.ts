/* @vitest-environment jsdom */
import { expect, it, vi } from "vitest";
import { AppFrameTransport, AppWebviewTransport, appHostRequest, createAppBridge, type McpAppView, type McpAppWebview } from "./app-host";
import { App } from "@modelcontextprotocol/ext-apps";
import { InMemoryTransport } from "@modelcontextprotocol/client";
import { z } from "zod/v4";
import { reduceToolCallResult, reduceToolCallStart } from "../../lib/tool-call-reducer";
import { toToolCallRecord } from "../transcript-hydration";
import { mergeResumeToolCalls } from "../../stores/shared-helpers";
import type { McpAppReceipt } from "../../protocol/mcp-app-types";

it.each([false, true])("publishes the resource's enforced CSP in the actual SDK handshake (readOnly=%s)", async readOnly => {
  const receipt: McpAppReceipt = { id: "owned", server: "owned", tool: "counter", title: "Counter",
    resourceUri: "ui://owned/counter", displayMode: "inline", readOnly };
  const csp = { connectDomains: ["https://api.owned.example"], resourceDomains: ["https://cdn.owned.example"],
    frameDomains: ["https://frame.owned.example"], baseUriDomains: ["https://base.owned.example"] };
  const view: McpAppView = { viewId: "view", frameUrl: "http://mcp-app-owned.localhost/frame", frameOrigin: "http://mcp-app-owned.localhost",
    mimeType: "text/html;profile=mcp-app", prefersBorder: false, readOnly, csp, toolInput: {}, toolResult: { content: [] },
    toolDefinition: { name: "counter", inputSchema: { type: "object" } }, widgetState: null };
  const bridge = createAppBridge(receipt, "original-conversation", view, {});
  const app = new App({ name: "Owned counter", version: "1" }, {}, { autoResize: false });
  const [hostTransport, appTransport] = InMemoryTransport.createLinkedPair();
  try {
    await bridge.connect(hostTransport);
    await app.connect(appTransport);
    expect(app.getHostCapabilities()?.sandbox).toEqual({ permissions: {}, csp });
    expect(app.getHostCapabilities()?.message).toEqual(readOnly ? undefined : { text: {} });
  } finally {
    await app.close();
    await bridge.close();
  }
});

it("binds App RPC to the actual iframe Window and exact sandbox origin", async () => {
  const frame = document.createElement("iframe");
  const other = document.createElement("iframe");
  document.body.append(frame, other);
  const origin = "http://mcp-app-owned.localhost:8799";
  const transport = new AppFrameTransport(frame, origin);
  const received = vi.fn(); transport.onmessage = received;
  await transport.start();
  const data = { jsonrpc: "2.0", method: "ui/notifications/initialized", params: {} };
  window.dispatchEvent(new MessageEvent("message", { data, source: frame.contentWindow, origin: "http://127.0.0.1:8799" }));
  window.dispatchEvent(new MessageEvent("message", { data, source: other.contentWindow, origin }));
  expect(received).not.toHaveBeenCalled();
  window.dispatchEvent(new MessageEvent("message", { data, source: frame.contentWindow, origin }));
  expect(received).toHaveBeenCalledTimes(1);
  expect(received).toHaveBeenCalledWith(data);
  await transport.close();
  window.dispatchEvent(new MessageEvent("message", { data, source: frame.contentWindow, origin }));
  expect(received).toHaveBeenCalledTimes(1);
  frame.remove(); other.remove();
});

it("keeps the registered App receipt through live results, history and reconnect", () => {
  const app: McpAppReceipt = { id: "a".repeat(32), server: "owned", tool: "counter", title: "Counter",
    resourceUri: "ui://owned/counter", displayMode: "inline", readOnly: false };
  const started = reduceToolCallStart(new Map(), { type: "tool_call", id: "actual", name: "mcp__owned__counter", args: {},
    mcp_app_resource_uri: app.resourceUri });
  const live = reduceToolCallResult(started, { type: "tool_result", id: "actual", summary: "Actual result", mcp_app: app }).get("actual")!;
  expect(live.mcpApp).toEqual(app);
  expect(toToolCallRecord({ ...live, mcpApp: undefined, mcp_app: app })?.mcpApp).toEqual(app);
  expect(mergeResumeToolCalls([], [{ id: "actual", name: live.name, args: {}, mcp_app: app }])[0]).toMatchObject({ record: { mcpApp: app } });
  expect(toToolCallRecord({ ...live, mcpApp: undefined, summary: JSON.stringify({ _meta: { ui: { resourceUri: app.resourceUri } } }) })?.mcpApp).toBeUndefined();
});

it("routes desktop App RPC through only its guest preload channel", async () => {
  const webview = document.createElement("webview") as McpAppWebview;
  webview.send = vi.fn();
  const transport = new AppWebviewTransport(webview);
  const received = vi.fn(), errors = vi.fn();
  transport.onmessage = received; transport.onerror = errors;
  await transport.start();
  const message = { jsonrpc: "2.0" as const, method: "ui/notifications/initialized", params: {} };
  const dispatch = (channel: string, value: unknown) => webview.dispatchEvent(Object.assign(new Event("ipc-message"), { channel, args: [value] }));
  dispatch("other-app:message", message);
  expect(received).not.toHaveBeenCalled();
  dispatch("minicode:mcpApp:message", message);
  expect(received).toHaveBeenCalledWith(message);
  dispatch("minicode:mcpApp:message", "invalid json-rpc");
  expect(errors).toHaveBeenCalledTimes(1);
  const delivery = transport.send(message);
  await Promise.resolve();
  expect(webview.send).not.toHaveBeenCalled();
  webview.dispatchEvent(new Event("dom-ready"));
  await delivery;
  expect(webview.send).toHaveBeenCalledWith("minicode:mcpApp:message", message);
  await transport.close();
  dispatch("minicode:mcpApp:message", message);
  expect(received).toHaveBeenCalledTimes(1);
});

it("forwards openai/resources/write and resources/subscribe+unsubscribe with SSE resource-updated notifications", async () => {
  const receipt: McpAppReceipt = {
    id: "viewer-app-1",
    server: "strict",
    tool: "open_owned",
    title: "Strict Viewer",
    resourceUri: "ui://strict/viewer.html",
    displayMode: "inline",
    readOnly: false,
  };
  const resourceUri = "codex-resource://owned-viewer-bridge-1";
  const view: McpAppView = {
    viewId: "view-1",
    frameUrl: "http://mcp-app-strict.localhost/frame",
    frameOrigin: "http://mcp-app-strict.localhost",
    mimeType: "text/html;profile=mcp-app",
    prefersBorder: false,
    readOnly: false,
    csp: {},
    hostResource: { uri: resourceUri, writable: true, subscribable: true },
    toolInput: { file: { name: "doc.strictview", resourceUri } },
    toolResult: { content: [] },
    toolDefinition: { name: "open_owned", inputSchema: { type: "object" } },
    widgetState: null,
  };

  let sseController: ReadableStreamDefaultController<Uint8Array> | null = null;
  let sseAborted = false;
  const postedRequests: Array<{ method: string; params: Record<string, unknown> }> = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.includes("/api/mcp/apps/viewer-app-1/events")) {
      init?.signal?.addEventListener("abort", () => { sseAborted = true; });
      const stream = new ReadableStream<Uint8Array>({
        start(controller) { sseController = controller; },
      });
      return new Response(stream, {
        status: 200,
        headers: { "Content-Type": "text/event-stream" },
      });
    }
    const body = JSON.parse(String(init?.body || "{}")) as {
      method: string;
      params: Record<string, unknown>;
    };
    postedRequests.push({ method: body.method, params: body.params });
    if (body.method === "openai/resources/write") {
      if (body.params.ifMatch === "stale-etag") {
        return new Response(JSON.stringify({ etag: "fresh-etag", outcome: "conflict" }), { status: 200 });
      }
      return new Response(JSON.stringify({ etag: "fresh-etag", outcome: "saved" }), { status: 200 });
    }
    if (body.method === "resources/subscribe" || body.method === "resources/unsubscribe") {
      return new Response(JSON.stringify({}), { status: 200 });
    }
    return new Response(JSON.stringify({}), { status: 200 });
  }) as unknown as typeof fetch;

  const bridge = createAppBridge(receipt, "conv-viewer", view, {});
  const app = new App({ name: "Strict Viewer", version: "1" }, {}, { autoResize: false });
  const [hostTransport, appTransport] = InMemoryTransport.createLinkedPair();
  const receivedUpdates: string[] = [];
  app.setNotificationHandler(
    "notifications/resources/updated",
    { params: z.object({ uri: z.string() }) },
    params => { receivedUpdates.push(params.uri); },
  );

  try {
    await bridge.connect(hostTransport);
    await app.connect(appTransport);
    expect(app.getHostCapabilities()?.experimental).toEqual({
      "openai/resource": { write: {} },
    });

    const writeSaved = await app.request(
      {
        method: "openai/resources/write",
        params: { uri: resourceUri, ifMatch: "etag-1", text: "HELLO" },
      },
      z.object({ etag: z.string(), outcome: z.enum(["saved", "conflict"]) }),
    );
    expect(writeSaved).toEqual({ etag: "fresh-etag", outcome: "saved" });

    const writeConflict = await app.request(
      {
        method: "openai/resources/write",
        params: { uri: resourceUri, ifMatch: "stale-etag", blob: "SGVsbG8=" },
      },
      z.object({ etag: z.string(), outcome: z.enum(["saved", "conflict"]) }),
    );
    expect(writeConflict).toEqual({ etag: "fresh-etag", outcome: "conflict" });

    await app.request(
      { method: "resources/subscribe", params: { uri: resourceUri } },
      z.object({}),
    );
    await vi.waitFor(() => expect(sseController).not.toBeNull());
    sseController!.enqueue(
      new TextEncoder().encode(
        `event: notification\ndata: ${JSON.stringify({
          method: "notifications/resources/updated",
          params: { uri: resourceUri },
        })}\n\n`,
      ),
    );
    await vi.waitFor(() => expect(receivedUpdates).toEqual([resourceUri]));

    await app.request(
      { method: "resources/unsubscribe", params: { uri: resourceUri } },
      z.object({}),
    );
    expect(sseAborted).toBe(true);
    expect(postedRequests.map(item => item.method)).toEqual([
      "openai/resources/write",
      "openai/resources/write",
      "resources/subscribe",
      "resources/unsubscribe",
    ]);
  } finally {
    globalThis.fetch = originalFetch;
    await app.close();
    await bridge.close();
  }
});

it("does not expose openai/resources/write on read-only host resource views", async () => {
  const receipt: McpAppReceipt = {
    id: "viewer-app-ro",
    server: "strict",
    tool: "open_owned",
    title: "Strict Viewer",
    resourceUri: "ui://strict/viewer.html",
    displayMode: "inline",
    readOnly: true,
  };
  const view: McpAppView = {
    viewId: "view-ro",
    frameUrl: "http://mcp-app-strict.localhost/frame",
    frameOrigin: "http://mcp-app-strict.localhost",
    mimeType: "text/html;profile=mcp-app",
    prefersBorder: false,
    readOnly: true,
    csp: {},
    hostResource: { uri: "codex-resource://owned-ro", writable: false, subscribable: true },
    toolInput: {},
    toolResult: { content: [] },
    toolDefinition: { name: "open_owned", inputSchema: { type: "object" } },
    widgetState: null,
  };
  const bridge = createAppBridge(receipt, "conv-ro", view, {});
  const app = new App({ name: "Strict Viewer", version: "1" }, {}, { autoResize: false });
  const [hostTransport, appTransport] = InMemoryTransport.createLinkedPair();
  try {
    await bridge.connect(hostTransport);
    await app.connect(appTransport);
    expect(app.getHostCapabilities()?.experimental).toBeUndefined();
    await expect(
      app.request(
        {
          method: "openai/resources/write",
          params: { uri: "codex-resource://owned-ro", text: "blocked" },
        },
        z.any(),
      ),
    ).rejects.toThrow(/Method not found|-32601/);
  } finally {
    await app.close();
    await bridge.close();
  }
});

it("handles non-JSON gateway errors and invalid JSON responses safely without leaking SyntaxError", async () => {
  const originalFetch = globalThis.fetch;
  try {
    globalThis.fetch = vi.fn(async () => new Response("<html><body>502 Bad Gateway</body></html>", {
      status: 502,
      statusText: "Bad Gateway",
      headers: { "Content-Type": "text/html" },
    })) as unknown as typeof fetch;

    await expect(appHostRequest("broken-app", "open", { conversation_id: "c1" }))
      .rejects.toThrow("MCP App request returned HTTP 502 (Bad Gateway)");

    globalThis.fetch = vi.fn(async () => new Response("upstream timeout", {
      status: 504,
      statusText: "Gateway Timeout",
      headers: { "Content-Type": "text/plain" },
    })) as unknown as typeof fetch;

    await expect(appHostRequest("broken-app", "request", { conversation_id: "c1" }))
      .rejects.toThrow("MCP App request returned HTTP 504: upstream timeout");

    globalThis.fetch = vi.fn(async () => new Response("<html>not json</html>", {
      status: 200,
      headers: { "Content-Type": "text/html" },
    })) as unknown as typeof fetch;

    await expect(appHostRequest("broken-app", "open", { conversation_id: "c1" }))
      .rejects.toThrow("MCP App open returned invalid JSON (HTTP 200)");
  } finally {
    globalThis.fetch = originalFetch;
  }
});
