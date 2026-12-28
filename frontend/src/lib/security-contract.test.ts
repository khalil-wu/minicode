import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

describe("frontend security contract", () => {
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
