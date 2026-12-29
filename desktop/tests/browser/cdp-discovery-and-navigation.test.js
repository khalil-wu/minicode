"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");

test("IPv6 discovery retains valid URL brackets", async () => {
  const cdp = require("../../cdp-bridge");
  const original = global.fetch;
  const urls = [];
  global.fetch = async (url) => {
    urls.push(new URL(url).hostname);
    return { ok: true, json: async () => url.endsWith("version") ? { Browser: "fixture" } : [] };
  };
  try {
    const result = await cdp.discoverChromeCdp("http://[::1]:9222");
    assert.equal(result.status, "connected");
    assert.equal(result.endpoint, "http://[::1]:9222");
    assert.deepEqual(urls, ["[::1]", "[::1]"]);
  } finally { global.fetch = original; }
});

test("discovery does not send redirected requests outside its endpoint", async () => {
  const cdp = require("../../cdp-bridge");
  let hits = 0;
  const sink = http.createServer((_request, response) => { hits++; response.end("{}"); });
  await new Promise((resolve) => sink.listen(0, "127.0.0.1", resolve));
  const sinkEndpoint = `http://127.0.0.1:${sink.address().port}`;
  const source = http.createServer((request, response) => {
    response.writeHead(302, { Location: `${sinkEndpoint}${request.url}` });
    response.end();
  });
  await new Promise((resolve) => source.listen(0, "127.0.0.1", resolve));
  try {
    const result = await cdp.discoverChromeCdp(`http://127.0.0.1:${source.address().port}`);
    assert.equal(result.status, "error");
    assert.equal(hits, 0);
  } finally {
    await Promise.all([new Promise((resolve) => source.close(resolve)), new Promise((resolve) => sink.close(resolve))]);
  }
});

test("Page.navigate errorText rejects before metadata or screenshot", async () => {
  const cdp = require("../../cdp-bridge");
  const originalFetch = global.fetch;
  const originalSocket = global.WebSocket;
  const calls = [];
  class Socket extends EventTarget {
    constructor() { super(); queueMicrotask(() => this.dispatchEvent(new Event("open"))); }
    send(data) {
      const message = JSON.parse(data); calls.push(message.method);
      queueMicrotask(() => {
        const event = new Event("message");
        event.data = JSON.stringify({ id: message.id, result: message.method === "Page.navigate" ? { errorText: "net::ERR_NAME_NOT_RESOLVED" } : {} });
        this.dispatchEvent(event);
      });
    }
    close() { this.dispatchEvent(new Event("close")); }
  }
  global.WebSocket = Socket;
  global.fetch = async (url) => ({ ok: true, json: async () => url.endsWith("version") ? {} : [{ id: "target", type: "page", webSocketDebuggerUrl: "ws://127.0.0.1:9222/page" }] });
  try {
    await assert.rejects(cdp.navigateChromeTarget("http://127.0.0.1:9222", "target", "https://missing.invalid"), /ERR_NAME_NOT_RESOLVED/);
    assert.equal(calls.includes("Page.captureScreenshot"), false);
    assert.equal(calls.includes("Runtime.evaluate"), false);
  } finally { global.fetch = originalFetch; global.WebSocket = originalSocket; }
});
