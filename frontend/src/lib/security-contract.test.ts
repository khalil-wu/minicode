import fs from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";

describe("frontend security contract", () => {
  it("bundles the configured endpoints without embedding the build host's environment", async () => {
    const { build } = await import("vite");
    const api = "https://api.example.test";
    const ws = "wss://events.example.test";
    const cache = "/private-build-cache/only-on-the-builder";
    const sentinel = "unused-renderer-variable";
    try {
      vi.stubEnv("VITE_API_BASE_URL", api);
      vi.stubEnv("VITE_WS_BASE_URL", ws);
      vi.stubEnv("VITE_CACHE_DIR", cache);
      vi.stubEnv("VITE_UNRELATED_TEST_VALUE", sentinel);
      const result = await build({
        configFile: false, envDir: false, publicDir: false, mode: "desktop-release", logLevel: "silent",
        build: {
          write: false,
          lib: { entry: path.resolve(__dirname, "../protocol/api.ts"), formats: ["es"], fileName: "api" },
        },
      });
      const code = (Array.isArray(result) ? result : [result]).flatMap(bundle =>
        "output" in bundle ? bundle.output.map(file => file.type === "chunk" ? file.code : "") : [],
      ).join("\n");
      // Avoid printing a bundle containing build environment values on failure.
      expect(code.includes(api)).toBe(true);
      expect(code.includes(ws)).toBe(true);
      expect(code.includes(cache)).toBe(false);
      expect(code.includes(sentinel)).toBe(false);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("declares a CSP for the app shell", () => {
    const indexPath = path.resolve(__dirname, "..", "..", "index.html");
    const html = fs.readFileSync(indexPath, "utf8");

    expect(html).toContain("Content-Security-Policy");
    expect(html).toContain("base-uri 'self'");
    expect(html).toContain("object-src 'none'");
    expect(html).toContain("img-src 'self' data: blob: https: http://localhost:* http://127.0.0.1:*");
    expect(html).not.toContain("frame-ancestors");
    expect(html).toContain("worker-src 'self' blob:");
    expect(html).toContain("script-src 'self' 'wasm-unsafe-eval';");
    expect(html).toContain('<script type="module" src="/theme-boot.js"></script>');
    expect(html).not.toContain("script-src 'unsafe-inline'");
    const scripts = /script-src ([^;]*);/.exec(html)![1];
    expect(scripts).not.toContain("'unsafe-inline'");
    expect(scripts).not.toContain("'unsafe-eval'");
  });

  it("preserves WASM permission while relaxing only Vite's development preamble", async () => {
    const { default: factory } = await import("../../vite.config");
    const config = await (factory as (environment: import("vite").ConfigEnv) => Promise<import("vite").UserConfig>)({ command: "serve", mode: "test" });
    const plugin = config.plugins!.find(candidate => candidate && "name" in candidate && candidate.name === "minicode-dev-csp-relax") as {
      apply: string; transformIndexHtml: (html: string) => string;
    };
    const html = fs.readFileSync(path.resolve(__dirname, "..", "..", "index.html"), "utf8");
    expect(plugin.apply).toBe("serve");
    const development = plugin.transformIndexHtml(html);
    const scripts = /script-src ([^;]*);/.exec(development)![1];
    expect(scripts).toContain("'wasm-unsafe-eval'");
    expect(scripts).toContain("'unsafe-inline'");
    expect(scripts).not.toContain("'unsafe-eval'");
    expect(development).toContain("object-src 'none'");
  });
});
