/* @vitest-environment node */
import { createServer, type IncomingMessage } from "node:http";
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { runInNewContext } from "node:vm";
import { JSDOM } from "jsdom";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createVisualizationHostHandlers, type VisualizationHostContext } from "./visualization-host-handlers";
import { exposeVisualizationHostRequest } from "./visualization-message-channel";
import {
  loadVisualizationState, readVisualization, readVisualizationStateRecords,
  saveVisualizationInteraction, saveVisualizationState, visualizationStateIdentity,
  type VisualizationReadOwner,
} from "./visualization-service";
import { VisualizationSourceCache } from "./visualization-source-cache";

const http = vi.hoisted(() => ({ origin: "" }));
vi.mock("../../protocol/api", async importOriginal => ({
  ...await importOriginal<typeof import("../../protocol/api")>(),
  apiBase: () => http.origin,
}));

const owner: VisualizationReadOwner = {
  sessionId: "original-session", displayHostId: "connected-remote", displayThreadId: "display-thread",
  sourceThreadId: "source-thread", turnId: "source-turn", environmentId: "source-environment",
};
const path = "/workspace/actual-chart.html";
const state = { modelContent: { selection: "public" }, privateContent: { selection: "private" } };
const records = { state: {}, interaction: {} };
const requests: { url: URL; body: unknown; contentType: string | undefined }[] = [];
let acceptedSession = owner.sessionId;
let saveReply: { ok: true } | { ok: false; reason: string } = { ok: true };
let readPlan: ({ status: number; body: unknown } | null)[] = [];

async function requestBody(request: IncomingMessage) {
  let contents = "";
  for await (const chunk of request) contents += chunk;
  return JSON.parse(contents);
}

const server = createServer(async (request, response) => {
  const url = new URL(request.url!, http.origin);
  requests.push({ url, body: await requestBody(request), contentType: request.headers["content-type"] });
  response.setHeader("Content-Type", "application/json");
  if (url.searchParams.get("session_id") !== acceptedSession) {
    response.writeHead(404);
    response.end(JSON.stringify({ detail: "The original visualization session is not connected" }));
    return;
  }
  if (url.pathname === "/api/visualizations/read" && readPlan.length > 0) {
    const next = readPlan.shift()!;
    if (next !== null) {
      response.writeHead(next.status);
      response.end(JSON.stringify(next.body));
      return;
    }
  }
  const results: Record<string, unknown> = {
    "/api/visualizations/read": { contents: "<section>Actual HTTP contents</section>", path },
    "/api/visualizations/state/load": { state },
    "/api/visualizations/state/save": saveReply,
    "/api/visualizations/state/interaction": { ok: true },
    "/api/visualizations/state/records": records,
  };
  response.end(JSON.stringify(results[url.pathname]));
});

beforeAll(async () => {
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address() as { port: number };
  http.origin = `http://127.0.0.1:${address.port}`;
});
beforeEach(() => { requests.length = 0; acceptedSession = owner.sessionId; saveReply = { ok: true }; readPlan = []; });
afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>(resolve => server.close(() => resolve()));
});

describe("ordinary visualization HTTP owner", () => {
  it("reads the actual source and keeps state identity on the display thread", async () => {
    const read = await readVisualization(owner, "actual-chart.html");
    expect(read).toEqual({ contents: "<section>Actual HTTP contents</section>", path });
    const [request] = requests;
    expect(request.url.searchParams.get("session_id")).toBe(owner.sessionId);
    expect(request.body).toEqual({ thread_id: owner.sourceThreadId, path: "actual-chart.html",
      turn_id: owner.turnId, environment_id: owner.environmentId });
    expect(visualizationStateIdentity(owner, "actual-chart.html", read!)).toEqual({
      hostId: owner.displayHostId, threadId: owner.displayThreadId, path,
    });
  });

  const operations = [
    { endpoint: "load", run: () => loadVisualizationState(owner, path), payload: { path }, reply: state },
    { endpoint: "save", run: () => saveVisualizationState(owner, path, state), payload: { path, state }, reply: { ok: true } },
    { endpoint: "interaction", run: () => saveVisualizationInteraction(owner, path, state.modelContent),
      payload: { path, state: state.modelContent }, reply: { ok: true } },
    { endpoint: "records", run: () => readVisualizationStateRecords(owner), payload: {}, reply: records },
  ];
  it.each(operations)("carries the captured display owner across real HTTP $endpoint", async operation => {
    expect(await operation.run()).toEqual(operation.reply);
    expect(requests).toHaveLength(1);
    const [request] = requests;
    expect(request.url.pathname).toBe(`/api/visualizations/state/${operation.endpoint}`);
    expect(request.url.searchParams.get("session_id")).toBe(owner.sessionId);
    expect(request.contentType).toBe("application/json");
    expect(request.body).toEqual({ thread_id: owner.displayThreadId, host_id: owner.displayHostId,
      ...operation.payload });
  });

  it("retains the original session rejection when another session is connected", async () => {
    acceptedSession = "replacement-session";
    await expect(loadVisualizationState(owner, path)).rejects.toMatchObject({
      status: 404, message: "The original visualization session is not connected",
    });
    expect(requests).toHaveLength(1);
    expect(requests[0].url.searchParams.get("session_id")).toBe(owner.sessionId);
  });
});

const require = createRequire(import.meta.url);
const { create: createWidgetRuntime } = require("../../../../desktop/visualization-sandbox/widget-runtime.js");
const { remoteCall } = require("../../../../desktop/visualization-sandbox/bootstrap.js");

/** Run the production-injected SDK and both production RPC receivers on real ports. */
function widgetSdk() {
  const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "https://sdk-fixture.test/" });
  const messages = new EventTarget(), guestEvents = new EventTarget(), lifetime = new AbortController();
  const unexpected = () => { throw Error("Unexpected host operation in widget state verification"); };
  const context: VisualizationHostContext = {
    identity: { sandboxId: "visualization-3333444455556666", initId: "sdk-init", origin: "https://sdk-fixture.test",
      src: "https://sdk-fixture.test/", partition: "sdk-fixture" },
    owner, statePath: path, widgetId: "actual-widget-id", downloadCapability: "sdk-download",
    signal: lifetime.signal, allowInteractions: () => true, active: () => true, hasFollowUpTarget: () => false,
    consumeNativeGesture: unexpected, heightMeasured: unexpected, documentReady: unexpected,
    reportError: unexpected, requestDisplayMode: unexpected, openExternal: unexpected, download: unexpected,
    confirmFollowUp: unexpected, sendFollowUp: unexpected, inputMethod: unexpected, clicked: unexpected,
    hover: unexpected, previewKey: unexpected, securityViolation: unexpected,
  };
  const handlers = createVisualizationHostHandlers(context);
  const hostPorts: Record<string, MessagePort> = {
    updateWidgetState: exposeVisualizationHostRequest(handlers.updateWidgetState, lifetime.signal),
  };
  const runtime = createWidgetRuntime({ document: dom.window.document, DOMParser: dom.window.DOMParser,
    crypto: { randomUUID }, addEventListener: messages.addEventListener.bind(messages),
    removeEventListener: messages.removeEventListener.bind(messages) },
  (name: string, args: unknown[], signal: AbortSignal) => remoteCall(hostPorts[name], args, { signal }));
  runtime.run({ html: "<section>Authored widget state check</section>", widgetId: context.widgetId, widgetState: null });
  const frame = dom.window.document.querySelector("iframe")!;
  const authored = new dom.window.DOMParser().parseFromString(frame.srcdoc, "text/html");
  const source = authored.querySelector("head > script")!.textContent!;
  const guest = runInNewContext(`${source}\nglobalThis`, {
    document: authored, MessageChannel, CustomEvent, setTimeout, clearTimeout, queueMicrotask,
    addEventListener: guestEvents.addEventListener.bind(guestEvents),
    removeEventListener: guestEvents.removeEventListener.bind(guestEvents),
    dispatchEvent: guestEvents.dispatchEvent.bind(guestEvents),
    parent: { postMessage(message: unknown, _origin: string, transfer: Transferable[]) {
      const event = new Event("message");
      Object.defineProperties(event, { source: { value: frame.contentWindow },
        data: { value: structuredClone(message, { transfer }) } });
      messages.dispatchEvent(event);
    } },
  });
  return { api: guest.openai as { widgetState: unknown; setWidgetState(value: unknown): Promise<void> },
    dispose() {
      guestEvents.dispatchEvent(new Event("pagehide")); runtime.dispose(); lifetime.abort();
      for (const port of Object.values(hostPorts)) port.close();
      dom.window.close();
    } };
}

describe("ordinary widget state MessagePorts receipt", () => {
  it("resolves the actual host void receipt after the HTTP save succeeds", async () => {
    const widget = widgetSdk();
    try {
      const saving = widget.api.setWidgetState(state);
      expect(widget.api.widgetState).toBe(state);
      await expect(saving).resolves.toBeUndefined();
      expect(requests).toHaveLength(1);
      expect(requests[0].url.searchParams.get("session_id")).toBe(owner.sessionId);
      expect(requests[0].body).toEqual({ thread_id: owner.displayThreadId, host_id: owner.displayHostId, path, state });
    } finally { widget.dispose(); }
  });

  it("retains the rejected state code and retryability through both real port bridges", async () => {
    saveReply = { ok: false, reason: "storage_unavailable" };
    const widget = widgetSdk();
    try {
      await expect(widget.api.setWidgetState(state)).rejects.toMatchObject({
        message: "The host could not persist the model context update", code: -32000,
        data: { code: "storage_unavailable", retryable: false },
      });
    } finally { widget.dispose(); }
  });

  it("preserves the original HTTP error when its captured session disconnects", async () => {
    acceptedSession = "replacement-session";
    const widget = widgetSdk();
    try {
      await expect(widget.api.setWidgetState(state)).rejects.toMatchObject({
        name: "ApiError", message: "The original visualization session is not connected",
      });
      expect(requests[0].url.searchParams.get("session_id")).toBe(owner.sessionId);
    } finally { widget.dispose(); }
  });
});

describe("visualization source cache busy retries and manual recovery", () => {
  it("retries transient 409 lifecycle-busy responses automatically and supports manual retry after exhaustion", async () => {
    readPlan = [
      { status: 409, body: { detail: "Conversation 'display-thread' lifecycle is in use" } },
      { status: 409, body: { detail: "Conversation 'display-thread' lifecycle is in use" } },
      null,
    ];
    const cache = new VisualizationSourceCache(readVisualization);
    const query = cache.acquire(owner, "actual-chart.html", "retry-ok");
    const listener = vi.fn();
    const stop = query.subscribe(listener);
    await vi.waitFor(() => expect(query.getSnapshot().loading).toBe(false), { timeout: 2_000 });
    expect(query.getSnapshot().error).toBeNull();
    expect(query.getSnapshot().data).toEqual({ contents: "<section>Actual HTTP contents</section>", path });
    expect(requests.filter(r => r.url.pathname === "/api/visualizations/read")).toHaveLength(3);
    stop();

    // Terminal 404 is never retried automatically, and manual retry() recovers once fixed.
    requests.length = 0;
    acceptedSession = "wrong-session";
    const failCache = new VisualizationSourceCache(readVisualization);
    const failQuery = failCache.acquire(owner, "actual-chart.html", "retry-manual");
    const stopFail = failQuery.subscribe(() => {});
    await vi.waitFor(() => expect(failQuery.getSnapshot().loading).toBe(false), { timeout: 2_000 });
    expect(failQuery.getSnapshot().error).toMatchObject({ status: 404 });
    expect(requests).toHaveLength(1);

    acceptedSession = owner.sessionId;
    failQuery.retry();
    await vi.waitFor(() => expect(failQuery.getSnapshot().loading).toBe(false), { timeout: 2_000 });
    expect(failQuery.getSnapshot().error).toBeNull();
    expect(failQuery.getSnapshot().data).toEqual({ contents: "<section>Actual HTTP contents</section>", path });
    stopFail();
  });

  it("W4FE1-09: supports cache invalidation, re-fetches null reads on fresh subscribe, and safely parses minicode://threads and fallback browserTabMention", async () => {
    let readCount = 0;
    const cache = new VisualizationSourceCache(async () => {
      readCount += 1;
      if (readCount === 1) return null;
      return { contents: `<section>v${readCount}</section>`, path };
    });
    const query = cache.acquire(owner, "dynamic.html", "inst-1");
    const stop1 = query.subscribe(() => {});
    await vi.waitFor(() => expect(query.getSnapshot().loading).toBe(false));
    expect(query.getSnapshot().data).toBeNull();
    stop1();

    // Fresh subscribe after null result must re-fetch rather than permanently lock null.
    const stop2 = query.subscribe(() => {});
    await vi.waitFor(() => expect(query.getSnapshot().data?.contents).toBe("<section>v2</section>"));

    // invalidate() forces a fresh reload for active subscribers.
    cache.invalidate(query.key);
    await vi.waitFor(() => expect(query.getSnapshot().data?.contents).toBe("<section>v3</section>"));
    stop2();
    cache.clear();

    const { nativePromptBrowserTab, nativePromptThreadLink } = await import("./visualization-prompt-references");
    const { createVisualizationPromptSchema } = await import("./visualization-prompt-schema");
    expect(nativePromptThreadLink("minicode://threads/conv-123")).toBe("minicode://threads/conv-123");
    const genericTab = "plugin://minicode-browser@local?mention=tab-v1&browserId=b1&tabId=t1&title=Docs&url=https%3A%2F%2Fexample.com";
    expect(nativePromptBrowserTab(genericTab)).toMatchObject({ label: "Docs", url: "https://example.com" });
    const schema = createVisualizationPromptSchema();
    const invalidTabNode = schema.nodes.browserTabMention.create({ path: "invalid://tab", faviconUrl: "" });
    expect(() => schema.nodes.browserTabMention.spec.toDOM!(invalidTabNode)).not.toThrow();
  });

  it("SVC-013: tracks active visualization threads and flushes in-flight writes before reading records", async () => {
    const { hasVisualizationStateForThread, resetVisualizationThreadStateForTests } = await import("./visualization-service");
    resetVisualizationThreadStateForTests();
    expect(hasVisualizationStateForThread(owner.displayHostId, owner.displayThreadId)).toBe(false);

    const writePromise = saveVisualizationInteraction(owner, path, {
      edits: [],
      selectedVariants: [{ carousel: 0, label: "Palette", variant: "cool" }],
    });
    expect(hasVisualizationStateForThread(owner.displayHostId, owner.displayThreadId)).toBe(true);
    expect(hasVisualizationStateForThread("other-host", owner.displayThreadId)).toBe(false);

    const readPromise = readVisualizationStateRecords(owner);
    await Promise.all([writePromise, readPromise]);
    expect(requests.map(req => req.url.pathname)).toEqual([
      "/api/visualizations/state/interaction",
      "/api/visualizations/state/records",
    ]);
    resetVisualizationThreadStateForTests();
  });
});
