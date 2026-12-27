import { afterEach, describe, expect, it, vi } from "vitest";
import { createHmac } from "node:crypto";
import { createServer } from "node:http";

const loadApi = async (env: Record<string, string | boolean | undefined> = {}) => {
  vi.resetModules();
  vi.stubGlobal("__MINICODE_RUNTIME__", undefined);
  vi.stubGlobal("location", {
    protocol: "http:",
    host: "127.0.0.1:5173",
  });
  vi.stubEnv("DEV", ("DEV" in env ? env.DEV : true) as never);
  vi.stubEnv("VITE_API_BASE_URL", env.VITE_API_BASE_URL as string | undefined);
  vi.stubEnv("VITE_WS_BASE_URL", env.VITE_WS_BASE_URL as string | undefined);
  vi.stubEnv("VITE_DEV_BACKEND_ORIGIN", env.VITE_DEV_BACKEND_ORIGIN as string | undefined);
  return import("./api");
};

describe("API error payloads", () => {
  it("preserves the reason from typed workspace failures and existing error formats", async () => {
    const { errorMessageFromResponseText } = await import("./api");
    expect(errorMessageFromResponseText(JSON.stringify({ detail: {
      code: "sandbox_unavailable", message: "Restricted executor is unavailable", environment_id: "remote-owned",
    } }), "Service Unavailable")).toBe("Restricted executor is unavailable");
    expect(errorMessageFromResponseText('{"detail":"Original executor refusal"}', "fallback")).toBe("Original executor refusal");
    expect(errorMessageFromResponseText('{"detail":[{"msg":"Missing root"},{"msg":"Invalid path"}]}', "fallback")).toBe("Missing root; Invalid path");
    expect(errorMessageFromResponseText("Plain error", "fallback")).toBe("Plain error");
    expect(errorMessageFromResponseText(" ", "fallback")).toBe("fallback");
  });
});

describe("api base URLs", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it("uses the current origin in dev so Vite proxy handles API and WS requests", async () => {
    const { apiBase, wsBase } = await loadApi({
      VITE_DEV_BACKEND_ORIGIN: "http://127.0.0.1:8000",
    });

    expect(apiBase()).toBe("http://127.0.0.1:5173");
    expect(wsBase()).toBe("ws://127.0.0.1:5173");
  });

  it("keeps using the Vite proxy in dev even when backend env overrides are present", async () => {
    const { apiBase, wsBase } = await loadApi({
      VITE_API_BASE_URL: "http://127.0.0.1:8000/",
      VITE_WS_BASE_URL: "ws://127.0.0.1:8000/",
    });

    expect(apiBase()).toBe("http://127.0.0.1:5173");
    expect(wsBase()).toBe("ws://127.0.0.1:5173");
  });

  it("uses the Vite proxy for runtime overrides that match the dev backend", async () => {
    vi.resetModules();
    vi.stubGlobal("location", {
      protocol: "http:",
      host: "127.0.0.1:5173",
    });
    vi.stubEnv("DEV", true as never);
    vi.stubEnv("VITE_DEV_BACKEND_ORIGIN", "http://127.0.0.1:8100");
    vi.stubEnv("VITE_WS_BASE_URL", "ws://127.0.0.1:8100");
    vi.stubGlobal("__MINICODE_RUNTIME__", {
      apiBaseUrl: "http://127.0.0.1:8100/",
      wsBaseUrl: "ws://127.0.0.1:8100/",
    });

    const api = await import("./api");

    expect(api.apiBase()).toBe("http://127.0.0.1:5173");
    expect(api.wsBase()).toBe("ws://127.0.0.1:5173");
  });

  it("honors runtime overrides in dev when they do not match the Vite proxy backend", async () => {
    vi.resetModules();
    vi.stubEnv("DEV", true as never);
    vi.stubEnv("VITE_DEV_BACKEND_ORIGIN", "http://127.0.0.1:8000");
    vi.stubGlobal("__MINICODE_RUNTIME__", {
      apiBaseUrl: "http://127.0.0.1:8100/",
      wsBaseUrl: "ws://127.0.0.1:8100/",
    });

    const api = await import("./api");

    expect(api.apiBase()).toBe("http://127.0.0.1:8100");
    expect(api.wsBase()).toBe("ws://127.0.0.1:8100");
  });

  it("keeps runtime tokens out of websocket URLs and exposes a subprotocol token", async () => {
    vi.resetModules();
    vi.stubEnv("DEV", true as never);
    vi.stubGlobal("__MINICODE_RUNTIME__", {
      wsBaseUrl: "ws://127.0.0.1:8100/",
      runtimeToken: "secret-token",
    });

    const api = await import("./api");
    const url = api.wsUrl("/ws", { session_id: "session-token-test" });

    expect(url).toBe("ws://127.0.0.1:8100/ws?session_id=session-token-test");
    expect(url).not.toContain("minicode_token");
    expect(api.wsProtocols()).toEqual(["minicode", "minicode-token.c2VjcmV0LXRva2Vu"]);
  });

  it("does not append runtime tokens to ordinary URLs and keeps query tokens scoped to raw resources", async () => {
    vi.resetModules();
    vi.stubEnv("DEV", false as never);
    vi.stubGlobal("__MINICODE_RUNTIME__", {
      apiBaseUrl: "http://127.0.0.1:8100/",
      runtimeToken: "secret-token",
    });
    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(1_700_000_000_000);

    const api = await import("./api");
    const rawUrl = new URL(api.workspaceRawResourceUrlWithToken(
      "docs/report.pdf",
      "C:\\Desktop\\MiniCode",
    ));
    const artifactUrl = new URL(api.artifactRawResourceUrlWithToken(
      "artifact-image-1",
      "session-image-1",
      "conversation-image-1",
    ));

    expect(rawUrl.origin + rawUrl.pathname).toBe("http://127.0.0.1:8100/api/workspace/raw");
    expect(rawUrl.searchParams.get("path")).toBe("docs/report.pdf");
    expect(rawUrl.searchParams.get("workspace_root")).toBe("C:\\Desktop\\MiniCode");
    expect(rawUrl.searchParams.get("minicode_token")).toBeNull();
    expect(rawUrl.searchParams.get("raw_token")).toMatch(/^1700000300\.[A-Za-z0-9_-]+$/);
    const expectedRawSig = createHmac("sha256", "secret-token")
      .update(JSON.stringify(["workspace_raw:v4", "", "", "", "C:\\Desktop\\MiniCode", "docs/report.pdf", 1700000300]))
      .digest("base64url");
    const expectedArtifactSig = createHmac("sha256", "secret-token")
      .update(JSON.stringify(["artifact_raw:v2", "session-image-1", "conversation-image-1", "artifact-image-1", 1700000300]))
      .digest("base64url");
    expect(rawUrl.searchParams.get("raw_token")).toBe(`1700000300.${expectedRawSig}`);
    expect(artifactUrl.origin + artifactUrl.pathname).toBe("http://127.0.0.1:8100/api/artifacts/raw");
    expect(artifactUrl.searchParams.get("artifact_id")).toBe("artifact-image-1");
    expect(artifactUrl.searchParams.get("session_id")).toBe("session-image-1");
    expect(artifactUrl.searchParams.get("conversation_id")).toBe("conversation-image-1");
    expect(artifactUrl.searchParams.get("asset_token")).toBe(`1700000300.${expectedArtifactSig}`);
    expect(artifactUrl.searchParams.get("minicode_token")).toBeNull();

    nowSpy.mockRestore();
  });

  it("W4LM-03: signs all canonical JSON-array asset tokens safely even when paths contain colons", async () => {
    vi.resetModules();
    vi.stubEnv("DEV", false as never);
    vi.stubGlobal("__MINICODE_RUNTIME__", {
      apiBaseUrl: "http://127.0.0.1:8100/",
      runtimeToken: "canonical-secret",
    });
    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(1_700_000_000_000);
    try {
      const api = await import("./api");
      const expires = 1_700_000_300;
      const sign = (fields: unknown[]) =>
        `${expires}.${createHmac("sha256", "canonical-secret").update(JSON.stringify(fields)).digest("base64url")}`;

      const ownedWorkspace = new URL(api.workspaceRawResourceUrlWithToken(
        "dir/a:b:c.png",
        "C:\\repo:one",
        undefined,
        { session_id: "sess:1", conversation_id: "conv:2", environment_id: "env:3" },
      ));
      expect(ownedWorkspace.searchParams.get("raw_token")).toBe(
        sign(["workspace_raw:v4", "sess:1", "conv:2", "env:3", "C:\\repo:one", "dir/a:b:c.png", expires]),
      );

      const skillUrl = new URL(api.skillAssetResourceUrlWithToken("C:\\skills\\demo:v1", "small"));
      expect(skillUrl.searchParams.get("asset_token")).toBe(
        sign(["skill_asset:v3", "", "C:\\skills\\demo:v1", "small", expires]),
      );

      const pluginUrl = new URL(api.pluginAssetResourceUrlWithToken("C:\\plugins\\ext:v1", "logo-dark"));
      expect(pluginUrl.searchParams.get("asset_token")).toBe(
        sign(["plugin_asset:v3", "", "C:\\plugins\\ext:v1", "logo-dark", expires]),
      );

      const attachmentUrl = new URL(api.attachmentRawResourceUrlWithToken("art:1", "sess:1", "conv:2"));
      expect(attachmentUrl.searchParams.get("asset_token")).toBe(
        sign(["attachment_raw:v3", "sess:1", "conv:2", "art:1", expires]),
      );

      const artifactUrl = new URL(api.artifactRawResourceUrlWithToken("art:2", "sess:1", "conv:2"));
      expect(artifactUrl.searchParams.get("asset_token")).toBe(
        sign(["artifact_raw:v2", "sess:1", "conv:2", "art:2", expires]),
      );

      expect(api.SIGNED_TOKEN_CANONICAL_KINDS).toEqual({
        workspaceRaw: "workspace_raw:v4",
        skillAsset: "skill_asset:v3",
        pluginAsset: "plugin_asset:v3",
        attachmentRaw: "attachment_raw:v3",
        artifactRaw: "artifact_raw:v2",
      });
      expect(api.SIGNED_TOKEN_LEGACY_COMPAT_PREFIXES).toEqual([
        "workspace_raw:v2:",
        "workspace_raw:v3:",
        "skill_asset:v1:",
        "plugin_asset:v1:",
        "attachment_raw:v2:",
        "artifact_raw:v1:",
      ]);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it.each([undefined, "", "/项目:one", "C:\\workspace\\项目:one"])(
    "binds both asset signatures to the exact workspace root %s",
    async (workspaceRoot) => {
      const api = await loadApi({ DEV: false });
      const secret = "workspace-asset-fixture-only";
      vi.stubGlobal("__MINICODE_RUNTIME__", { runtimeToken: secret });
      const nowSpy = vi.spyOn(Date, "now").mockReturnValue(1_700_000_000_000);
      try {
        const path = "C:\\bundles\\图标:one";
        const urls = [
          ["skill_asset:v3", "large", api.skillAssetResourceUrlWithToken(path, "large", undefined, workspaceRoot)],
          ["plugin_asset:v3", "logo-dark", api.pluginAssetResourceUrlWithToken(path, "logo-dark", undefined, workspaceRoot)],
        ] as const;
        for (const [kind, variant, resource] of urls) {
          const url = new URL(resource);
          const expected = createHmac("sha256", secret)
            .update(JSON.stringify([kind, workspaceRoot ?? "", path, variant, 1_700_000_300]))
            .digest("base64url");
          expect(url.searchParams.get("asset_token")).toBe(`1700000300.${expected}`);
          expect(url.searchParams.get("workspace_root")).toBe(workspaceRoot ?? null);
          expect(url.searchParams.get("minicode_token")).toBeNull();
        }
      } finally {
        nowSpy.mockRestore();
      }
    },
  );

  it("changes both asset signatures when the owner workspace changes", async () => {
    const api = await loadApi({ DEV: false });
    vi.stubGlobal("__MINICODE_RUNTIME__", { runtimeToken: "workspace-asset-fixture-only" });
    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(1_700_000_000_000);
    try {
      const skill = (root: string) => new URL(api.skillAssetResourceUrlWithToken("/skills/icon", "small", undefined, root));
      const plugin = (root: string) => new URL(api.pluginAssetResourceUrlWithToken("/plugins/icon", "logo", undefined, root));
      for (const resource of [skill, plugin]) {
        expect(resource("/owner:a").searchParams.get("asset_token"))
          .not.toBe(resource("/owner:b").searchParams.get("asset_token"));
      }
    } finally {
      nowSpy.mockRestore();
    }
  });
});

describe("HTTP operation lifetime", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it.each(["deadline", "caller abort"])("owns a stalled body until %s closes the actual connection", async (mode) => {
    let closed!: () => void;
    const disconnected = new Promise<void>((resolve) => { closed = resolve; });
    const server = createServer((request, response) => {
      response.writeHead(200, { "content-type": "application/json" });
      if (request.url === "/warm") { response.end("{}"); return; }
      response.flushHeaders();
      response.write('{"pending":');
      response.on("close", closed);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address() as { port: number };
    const url = `http://127.0.0.1:${address.port}`;
    const caller = new AbortController();
    try {
      const api = await loadApi();
      await (await api.fetchWithTimeout(`${url}/warm`)).json();
      const response = await api.fetchWithTimeout(`${url}/stall`, { signal: caller.signal }, {
        timeoutMs: mode === "deadline" ? 200 : 5_000,
        timeoutMessage: "Body deadline expired",
      });
      expect(response.url).toBe(`${url}/stall`);
      const body = response.json();
      const reason = new Error("User cancelled the body");
      const failed = mode === "deadline"
        ? expect(body).rejects.toThrow("Body deadline expired")
        : expect(body).rejects.toBe(reason);
      if (mode === "caller abort") caller.abort(reason);
      await failed;
      await disconnected;
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("ends the request authority when a body consumer cancels", async () => {
    const cancelled = vi.fn();
    const source = new ReadableStream<Uint8Array>({ cancel: cancelled });
    vi.stubGlobal("fetch", vi.fn(async () => new Response(source)));
    const { fetchWithTimeout } = await loadApi();
    const caller = new AbortController();
    const remove = vi.spyOn(caller.signal, "removeEventListener");
    const response = await fetchWithTimeout("http://example.test", { signal: caller.signal });
    await response.body!.cancel("consumer cancelled");
    expect(cancelled).toHaveBeenCalledWith("consumer cancelled");
    expect(remove).toHaveBeenCalledWith("abort", expect.any(Function));
    remove.mockRestore();
  });

  it("W10SELF-01: refreshes apiBase, wsBase, runtimeToken, and wsProtocols dynamically on runtime update without page reload", async () => {
    const api = await loadApi({ DEV: false });
    vi.stubGlobal("__MINICODE_RUNTIME__", {
      apiBaseUrl: "http://127.0.0.1:8101",
      wsBaseUrl: "ws://127.0.0.1:8101",
      runtimeToken: "initial-token",
      windowBindingToken: "win-1",
    });
    expect(api.apiBase()).toBe("http://127.0.0.1:8101");
    expect(api.wsBase()).toBe("ws://127.0.0.1:8101");
    expect(api.runtimeToken()).toBe("initial-token");
    expect(api.wsProtocols()).toContain("minicode-window.win-1");

    const changed = api.applyRuntimeConfigUpdate({
      revision: 2,
      reattach: true,
      apiBaseUrl: "http://127.0.0.1:8202",
      wsBaseUrl: "ws://127.0.0.1:8202",
      runtimeToken: "reattached-token",
      windowBindingToken: "win-2",
    });
    expect(changed).toBe(true);
    expect(api.apiBase()).toBe("http://127.0.0.1:8202");
    expect(api.wsBase()).toBe("ws://127.0.0.1:8202");
    expect(api.runtimeToken()).toBe("reattached-token");
    expect(api.wsProtocols()).toContain("minicode-window.win-2");
    expect(new Headers(api.authHeaders()).get("X-MiniCode-Token")).toBe("reattached-token");
    api.resetRuntimeConfigOverrideForTests();
  });

  it("W5FE1-09: clears header timeout and caller abort listener immediately for unconsumed responses and fails fast on empty artifact download params", async () => {
    const source = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"ok":true}'));
      },
    });
    let fetchSignal: AbortSignal | undefined;
    const fetchMock = vi.fn(async (_input: unknown, init?: RequestInit) => {
      fetchSignal = init?.signal ?? undefined;
      return new Response(source, { status: 200 });
    });
    vi.stubGlobal("fetch", fetchMock);
    const api = await loadApi();
    const caller = new AbortController();
    const removeSpy = vi.spyOn(caller.signal, "removeEventListener");
    const response = await api.fetchWithTimeout("http://example.test/mkdir", { signal: caller.signal }, {
      timeoutMs: 30,
      timeoutMessage: "Should not fire for unconsumed response",
    });

    // Header timer and caller listener are already cleared once headers resolve.
    expect(removeSpy).toHaveBeenCalledWith("abort", expect.any(Function));
    expect(source.locked).toBe(false);
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(fetchSignal?.aborted).toBe(false);
    await response.body!.cancel();
    removeSpy.mockRestore();

    // Missing artifact download parameters fail fast without issuing fetch("").
    fetchMock.mockClear();
    await expect(api.fetchArtifactOriginal("", "conv-1", "art-1")).rejects.toThrow("缺少产物下载参数");
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
