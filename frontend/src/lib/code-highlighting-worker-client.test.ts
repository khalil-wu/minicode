import { afterEach, expect, it, vi } from "vitest";

vi.unmock("./code-highlighting-worker-client");
afterEach(() => { vi.unstubAllGlobals(); vi.resetModules(); });

it("routes concurrent languages and theme generations to their own callers", async () => {
  let created: any;
  vi.stubGlobal("Worker", class {
    requests: any[] = [];
    onmessage!: (event: any) => void;
    onerror!: (event: any) => void;
    constructor() { created = this; }
    postMessage(data: any) { this.requests.push(data); }
  });
  const { highlightCodeInWorker } = await import("./code-highlighting-worker-client");
  const old = highlightCodeInWorker("const old = 1", "typescript", "codex", "light");
  const current = highlightCodeInWorker("print('current')", "python", "github", "dark");
  const [a, b] = created.requests;
  expect(a.theme).toBe("codex"); expect(b.variant).toBe("dark");
  created.onmessage({ data: { requestId: b.requestId, lines: [`<span>${b.code}</span>`] } });
  expect(await current).toEqual(["<span>print('current')</span>"]);
  created.onmessage({ data: { requestId: a.requestId, error: "grammar failed" } });
  await expect(old).rejects.toThrow("grammar failed");
  const interrupted = highlightCodeInWorker("next", "text", "codex", "light");
  created.onerror({ message: "worker stopped" });
  await expect(interrupted).rejects.toThrow("worker stopped");
  await expect(highlightCodeInWorker("later", "text", "codex", "light")).rejects.toThrow("worker stopped");
});

it("forwards Markdown scope and streaming cache options without mixing concurrent callers or late worker replies", async () => {
  let created: any;
  vi.stubGlobal("Worker", class {
    requests: any[] = [];
    onmessage!: (event: any) => void;
    constructor() { created = this; }
    postMessage(data: any) { this.requests.push(data); }
  });
  const { highlightCodeInWorker } = await import("./code-highlighting-worker-client");
  const first = highlightCodeInWorker('const greeting = "Hel', "javascript", "codex", "dark", { scope: "markdown", cache: false });
  const complete = highlightCodeInWorker("unknown source", undefined, "codex", "light", { scope: "markdown", cache: true });
  expect(created.requests[0].options).toEqual({ scope: "markdown", cache: false });
  expect(created.requests[1].options).toEqual({ scope: "markdown", cache: true });
  expect(created.requests[1].language).toBeUndefined();
  expect(() => created.onmessage({ data: { requestId: 987654, lines: ["obsolete"] } })).not.toThrow();
  created.onmessage({ data: { requestId: created.requests[1].requestId, lines: ["complete"] } });
  created.onmessage({ data: { requestId: created.requests[0].requestId, lines: ["stream"] } });
  expect(await complete).toEqual(["complete"]);
  expect(await first).toEqual(["stream"]);
  expect(() => created.onmessage({ data: { requestId: created.requests[0].requestId, lines: ["duplicate"] } })).not.toThrow();
});

it.each(["construction", "runtime", "response", "postMessage"])("falls back to the actual Markdown classifier after worker %s failure", async kind => {
  let created: any;
  vi.stubGlobal("Worker", class {
    requests: any[] = [];
    onmessage!: (event: any) => void;
    onerror!: (event: any) => void;
    constructor() {
      if (kind === "construction") throw new Error("worker unavailable");
      created = this;
    }
    postMessage(data: any) {
      if (kind === "postMessage") throw new Error("worker unavailable");
      this.requests.push(data);
    }
    terminate() {}
  });
  const { highlightCodeInWorker } = await import("./code-highlighting-worker-client");
  const source = 'const greeting = "Hel';
  const result = highlightCodeInWorker(source, "javascript", "dracula", "dark", { scope: "markdown", cache: false });
  if (kind === "runtime") created.onerror({ message: "worker unavailable" });
  if (kind === "response") created.onmessage({ data: { requestId: created.requests[0].requestId, error: "worker unavailable" } });
  expect(await result).toEqual(['<span class="hljs-keyword">const </span><span class="hljs-variable">greeting </span><span class="hljs-operator">= </span><span class="hljs-string">&quot;Hel</span>']);
});
