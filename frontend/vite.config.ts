/// <reference types="vitest/config" />
import { defineConfig, loadEnv, type Plugin, type UserConfig } from "vite";
import react from "@vitejs/plugin-react";
import fs from "fs";
import path from "path";
import ts from "typescript";
import { resolveMiniCodeDevBackendOrigins } from "./src/lib/dev-backend.ts";

const EXPECTED_PROXY_DISCONNECT_CODES = new Set(["ECONNRESET", "ECONNABORTED", "EPIPE"]);

const isExpectedProxyDisconnect = (error: unknown): boolean => {
  const err = error as { code?: unknown; message?: unknown };
  const code = typeof err.code === "string" ? err.code : "";
  const message = typeof err.message === "string" ? err.message.toLowerCase() : "";
  return (
    EXPECTED_PROXY_DISCONNECT_CODES.has(code)
    || message.includes("socket hang up")
    || message.includes("aborted")
    || message.includes("premature close")
  );
};

const configureQuietProxy = (label: string) => (proxy: { on: (event: "error", handler: (error: unknown) => void) => void }) => {
  proxy.on("error", (error) => {
    if (isExpectedProxyDisconnect(error)) return;
    console.warn(`[MiniCode] Vite proxy error (${label}):`, error);
  });
};

// Dev-only: index.html ships a strict CSP for the packaged
// Electron build, but Vite's react-refresh preamble is an inline module script
// and would be blocked, black-screening the dev renderer. Relax script-src for
// `vite serve` only; production builds keep the strict policy untouched.
const devCspRelaxPlugin = {
  name: "minicode-dev-csp-relax",
  apply: "serve" as const,
  transformIndexHtml(html: string): string {
    return html.replace(
      "script-src 'self' 'wasm-unsafe-eval';",
      "script-src 'self' 'wasm-unsafe-eval' 'unsafe-inline' http://localhost:* http://127.0.0.1:*;",
    );
  },
};

// Loading main in the Mini renderer or isolated annotation view can initialize
// shared services without a settings host. Check emitted static imports,
// including transitive shared chunks, without rejecting lazy imports.
const miniEntryIsolation: Plugin = {
  name: "minicode-mini-entry-isolation",
  apply: "build",
  generateBundle(_options, bundle) {
    const entries = Object.values(bundle).filter((item) => item.type === "chunk" && item.isEntry);
    const main = entries.find((item) => item.name === "main");
    if (!main) this.error("Expected the main renderer entry");
    for (const name of ["miniQuickChat", "browserCommentEditor"]) {
      const entry = entries.find(item => item.name === name);
      if (!entry) this.error(`Expected the ${name} renderer entry`);
      const paths = new Map([[entry.fileName, [entry.fileName]]]);
      for (const [fileName, route] of paths) {
        if (fileName === main.fileName) this.error(`${name} statically imports main: ${route.join(" -> ")}`);
        const chunk = bundle[fileName];
        if (chunk?.type !== "chunk") continue;
        for (const dependency of chunk.imports) {
          if (!paths.has(dependency)) paths.set(dependency, [...route, dependency]);
        }
      }
    }
  },
};

// Old chunks stay on disk for open renderers. Record only this build's output
// so the desktop packager can distinguish it from a previous release.
const desktopRendererFiles: Plugin = {
  name: "minicode-desktop-renderer-files",
  apply: (_config, env) => env.command === "build" && env.mode === "desktop-release",
  generateBundle: {
    order: "post",
    handler(_options, bundle) {
      this.emitFile({
        type: "asset",
        fileName: ".minicode-renderer-files.json",
        source: JSON.stringify(Object.keys(bundle).sort()),
      });
    },
  },
};

// Fallback to vendor/vscode/src only when vendor/vscode/out does not exist on
// disk (e.g. clean CI checkouts), keeping compiled out/ builds untouched.
const vscodeRoot = path.resolve(import.meta.dirname, "../vendor/vscode");
const vscodeOut = path.join(vscodeRoot, "out");
const vscodeSrc = path.join(vscodeRoot, "src");
const vscodeSourceSashFallback: Plugin = {
  name: "minicode-vscode-source-sash-fallback",
  enforce: "pre",
  resolveId(source, importer) {
    if (!importer || !source.startsWith(".")) return null;
    const cleanImporter = importer.split("?")[0];
    const resolved = path.resolve(path.dirname(cleanImporter), source);
    if (resolved.startsWith(vscodeOut + path.sep)) {
      if (fs.existsSync(resolved)) return null;
      const rel = path.relative(vscodeOut, resolved);
      if (rel.endsWith(".css")) {
        const cssPath = path.join(vscodeSrc, rel);
        if (fs.existsSync(cssPath)) return cssPath;
      }
      if (rel.endsWith(".js")) {
        const tsPath = path.join(vscodeSrc, rel.slice(0, -3) + ".ts");
        if (fs.existsSync(tsPath)) return tsPath;
      }
    }
    if (cleanImporter.startsWith(vscodeSrc + path.sep)) {
      if (source.endsWith(".js")) {
        const tsPath = resolved.slice(0, -3) + ".ts";
        if (fs.existsSync(tsPath)) return tsPath;
      }
      if (source.endsWith(".css") && fs.existsSync(resolved)) return resolved;
    }
    return null;
  },
  load(id) {
    const cleanId = id.split("?")[0];
    if (cleanId.startsWith(vscodeSrc + path.sep) && cleanId.endsWith(".ts")) {
      const code = fs.readFileSync(cleanId, "utf8");
      const out = ts.transpileModule(code, {
        fileName: cleanId,
        compilerOptions: {
          target: ts.ScriptTarget.ES2022,
          module: ts.ModuleKind.ESNext,
          experimentalDecorators: true,
          useDefineForClassFields: false,
          sourceMap: false,
        },
      });
      return { code: out.outputText, map: null };
    }
    return null;
  },
};

export default defineConfig(async ({ command, mode }): Promise<UserConfig> => {
  const desktopRelease = mode === "desktop-release";
  // Always resolve env files from the frontend project directory.
  const env = loadEnv(mode, import.meta.dirname, "");
  const isVitest = process.env.VITEST === "true" || process.env.NODE_ENV === "test";
  const isPreview = process.argv.includes("preview");
  const backendCandidates = [
    process.env.MINICODE_API_BASE_URL,
    process.env.MINICODE_WS_BASE_URL,
    process.env.VITE_DEV_BACKEND_ORIGIN,
    process.env.VITE_API_BASE_URL,
    process.env.VITE_WS_BASE_URL,
    env.MINICODE_API_BASE_URL,
    env.MINICODE_WS_BASE_URL,
    env.VITE_DEV_BACKEND_ORIGIN,
    env.VITE_API_BASE_URL,
    env.VITE_WS_BASE_URL,
  ];
  const resolvedBackend =
    command === "serve" && !isVitest && !isPreview
      ? await resolveMiniCodeDevBackendOrigins({ candidates: backendCandidates,
          wsBaseUrl: process.env.MINICODE_WS_BASE_URL || process.env.VITE_WS_BASE_URL || env.MINICODE_WS_BASE_URL || env.VITE_WS_BASE_URL,
        })
      : (() => {
          const apiBaseUrl =
            process.env.VITE_API_BASE_URL ||
            env.VITE_API_BASE_URL ||
            process.env.VITE_DEV_BACKEND_ORIGIN ||
            env.VITE_DEV_BACKEND_ORIGIN ||
            "http://127.0.0.1:8000";
          const wsBaseUrl =
            process.env.VITE_WS_BASE_URL ||
            env.VITE_WS_BASE_URL ||
            apiBaseUrl.replace(/^http/i, "ws");
          return { apiBaseUrl, wsBaseUrl };
        })();
  const backendOrigin = resolvedBackend.apiBaseUrl;
  const wsOrigin = resolvedBackend.wsBaseUrl;
  const wsProxyTarget = wsOrigin.replace(/^ws/i, "http");
  if (command === "serve" && !isVitest && !isPreview) {
    console.info(`[MiniCode] Vite dev backend: ${backendOrigin} (${wsOrigin})`);
  }
  const viteCacheDir =
    process.env.VITE_CACHE_DIR?.trim()
    || (command === "serve" ? process.env.MINICODE_E2E_VITE_CACHE_DIR?.trim() : undefined)
    || undefined;
  return {
    base: "./",
    ...(viteCacheDir ? { cacheDir: viteCacheDir } : {}),
    worker: { format: "es" },
    plugins: [vscodeSourceSashFallback, react(), devCspRelaxPlugin, miniEntryIsolation, desktopRendererFiles],
    // The workspace TypeScript service lives behind a Worker URL. Include its
    // import graph in the initial scan so opening the editor cannot replace
    // optimized React dependencies while a lazy panel is being loaded.
    optimizeDeps: {
      entries: ["index.html", "dictation-setup.html", "mini-quick-chat.html", "browser-comment-editor.html", "src/panels/workspace-typescript-worker.ts"],
    },
    test: {
      setupFiles: [path.resolve(import.meta.dirname, "tests/support/setup-browser.ts")],
      exclude: ["tests/e2e/**", "node_modules/**", ".minicode/**"],
      testTimeout: 10_000,
      ...(Number(process.versions.node.split(".")[0]) >= 25
        ? { execArgv: ["--no-experimental-webstorage"] }
        : {}),
    },
    resolve: {
      alias: {
        "@": path.resolve(import.meta.dirname, "./src"),
      },
    },
    server: {
      port: 5173,
      fs: {
        allow: Array.from(new Set([
          import.meta.dirname,
          vscodeRoot,
          (() => {
            try { return fs.realpathSync(vscodeRoot); } catch { return vscodeRoot; }
          })(),
          (() => {
            try { return fs.realpathSync(path.join(import.meta.dirname, "node_modules")); } catch { return path.join(import.meta.dirname, "node_modules"); }
          })(),
        ])),
      },
      proxy: {
        "/ws": {
          target: wsProxyTarget,
          ws: true,
          changeOrigin: true,
          configure: configureQuietProxy("ws"),
        },
        "/api": {
          target: backendOrigin,
          changeOrigin: true,
          configure: configureQuietProxy("api"),
        },
        "/health": {
          target: backendOrigin,
          changeOrigin: true,
          configure: configureQuietProxy("health"),
        },
      },
    },
    build: {
      outDir: desktopRelease ? ".tmp/desktop-release" : "dist",
      // An open desktop renderer may still import its previous hashed chunks.
      // Retain them until that window reloads into the newly built index.
      emptyOutDir: !desktopRelease,
      chunkSizeWarningLimit: 1000,
      modulePreload: {
        resolveDependencies(_filename, dependencies) {
          return dependencies.filter((dependency) => (
            !dependency.includes("/monaco-")
            && !dependency.includes("/editor.worker-")
            && !dependency.includes("/elk-vendor-")
          ));
        },
      },
      rollupOptions: {
        input: {
          main: path.resolve(import.meta.dirname, "index.html"),
          dictationSetup: path.resolve(import.meta.dirname, "dictation-setup.html"),
          miniQuickChat: path.resolve(import.meta.dirname, "mini-quick-chat.html"),
          browserCommentEditor: path.resolve(import.meta.dirname, "browser-comment-editor.html"),
        },
        output: {
          codeSplitting: {
            includeDependenciesRecursively: false,
            groups: [
              // Keep Vite's virtual preload helper out of lazy Monaco chunks so
              // entry/core chunks never statically import monaco-*.js/.css.
              {
                name: "vite-preload-helper",
                test: /vite[\\/]preload-helper/,
                priority: 100,
              },
              {
                name: "agent-avatars",
                test: (id) => {
                  const normalized = id.replace(/\\/g, "/");
                  return (
                    normalized.endsWith("/src/lib/agent-avatar-assets.ts")
                    || normalized.includes("/src/assets/agent-avatars/")
                  );
                },
                priority: 85,
              },
              { name: "react-vendor", test: /[\\/]node_modules[\\/](?:react|react-dom|scheduler)[\\/]/, priority: 80 },
              { name: "motion-vendor", test: /[\\/]node_modules[\\/](?:framer-motion|motion|motion-dom|motion-utils)[\\/]/, priority: 75 },
              { name: "runtime-vendor", test: /[\\/]node_modules[\\/](?:zod|culori|@noble[\\/]hashes|zustand)[\\/]/, priority: 70 },
              { name: "elk-vendor", test: /[\\/]node_modules[\\/](?:.*[\\/])?elkjs[\\/]/, priority: 65 },
              { name: "composer-richtext-vendor", test: /[\\/]node_modules[\\/](?:prosemirror-[^\\/]+|orderedmap|rope-sequence|w3c-keyname)[\\/]/, priority: 60 },
              { name: "interaction-vendor", test: /[\\/]node_modules[\\/](?:@dnd-kit|@tanstack)[\\/]/, priority: 55 },
              { name: "monaco-react", test: /[\\/]node_modules[\\/].*[\\/]@monaco-editor[\\/]react[\\/]/, priority: 50 },
              { name: "monaco-languages", test: /[\\/]node_modules[\\/].*[\\/]monaco-editor[\\/]esm[\\/]vs[\\/]languages[\\/]definitions[\\/]/, priority: 50 },
              {
                debugName: "monaco-features",
                test: /[\\/]node_modules[\\/].*[\\/]monaco-editor[\\/]esm[\\/]vs[\\/]features[\\/]/,
                name: (id) => {
                  const normalized = id.replace(/\\/g, "/");
                  const feature = normalized.split("/monaco-editor/esm/vs/features/")[1]?.split("/")[0];
                  return feature ? `monaco-contrib-${feature}` : null;
                },
                priority: 50,
              },
              {
                debugName: "monaco-contrib",
                test: /[\\/]node_modules[\\/].*[\\/]monaco-editor[\\/]esm[\\/]vs[\\/]editor[\\/]contrib[\\/]/,
                name: (id) => {
                  const normalized = id.replace(/\\/g, "/");
                  const feature = normalized.split("/monaco-editor/esm/vs/editor/contrib/")[1]?.split("/")[0];
                  return feature ? `monaco-contrib-${feature}` : null;
                },
                priority: 50,
              },
              { name: "monaco-editor-ui", test: /[\\/]node_modules[\\/].*[\\/]monaco-editor[\\/]esm[\\/]vs[\\/]editor[\\/]browser[\\/]/, priority: 48 },
              { name: "monaco-editor-core", test: /[\\/]node_modules[\\/].*[\\/]monaco-editor[\\/]esm[\\/]vs[\\/]editor[\\/]common[\\/]/, priority: 48 },
              { name: "monaco-platform", test: /[\\/]node_modules[\\/].*[\\/]monaco-editor[\\/]esm[\\/]vs[\\/]platform[\\/]/, priority: 48 },
              { name: "monaco-base", test: /[\\/]node_modules[\\/].*[\\/]monaco-editor[\\/]esm[\\/]vs[\\/]base[\\/]/, priority: 48 },
              {
                name: "i18n-source-defaults",
                test: (id) => id.replace(/\\/g, "/").endsWith("/src/i18n/source-message-defaults.json"),
                priority: 46,
              },
              {
                name: "i18n-source-zh",
                test: (id) => id.replace(/\\/g, "/").endsWith("/src/i18n/source-message-seed.zh-CN.json"),
                priority: 46,
              },
              {
                name: "markdown-vendor",
                test: (id) => {
                  const normalized = id.replace(/\\/g, "/");
                  if (!normalized.includes("/node_modules/")) return false;
                  return (
                    normalized.includes("/react-markdown/")
                    || normalized.includes("/marked/")
                    || normalized.includes("/remark-")
                    || normalized.includes("/rehype-")
                    || normalized.includes("/unified/")
                    || normalized.includes("/micromark")
                    || normalized.includes("/mdast-")
                    || normalized.includes("/hast-")
                    || normalized.includes("/unist-")
                    || normalized.includes("/vfile")
                    || normalized.includes("/katex/")
                    || /\/node_modules\/(?:@ungap\/structured-clone|bail|ccount|character-entities(?:-[^/]+)?|character-reference-invalid|comma-separated-tokens|decode-named-character-reference|dequal|devlop|entities|escape-string-regexp|estree-util-[^/]+|extend|hastscript|html-url-attributes|html-void-elements|inline-style-parser|is-alphabetical|is-alphanumerical|is-decimal|is-hexadecimal|is-plain-obj|linkify-it|longest-streak|markdown-it|markdown-table|mdurl|parse-entities|parse5|property-information|punycode\.js|space-separated-tokens|stringify-entities|style-to-js|style-to-object|trim-lines|trough|uc\.micro|web-namespaces|zwitch)\//.test(normalized)
                  );
                },
                priority: 45,
              },
              {
                name: "icons-vendor",
                test: (id) => {
                  const normalized = id.replace(/\\/g, "/");
                  if (!normalized.includes("/node_modules/")) return false;
                  return (
                    normalized.includes("/@iconify/")
                    || normalized.includes("/@iconify-icons/")
                    || normalized.includes("/@lobehub/icons")
                    || normalized.includes("/lucide-react/")
                    || normalized.includes("/material-icon-theme/")
                  );
                },
                priority: 45,
              },
              {
                name: "markdown-renderer",
                test: (id) => {
                  const normalized = id.replace(/\\/g, "/");
                  return (
                    normalized.endsWith("/src/chat/messages/MarkdownRenderer.tsx")
                    || normalized.endsWith("/src/lib/markdown-clipboard.ts")
                    || (
                      normalized.includes("/src/chat/visualizations/")
                      // The Mini entry needs the projection and its data dependencies via
                      // sendChatMessage. Bundling them with MarkdownRenderer pulls the
                      // main window back into Mini before its settings host is initialized.
                      && !/\/chat\/visualizations\/visualization-(?:state-projection|service|primitives|reference)\.ts$/.test(normalized)
                    )
                  );
                },
                priority: 44,
              },
              {
                name: "icon-artwork",
                test: (id) => {
                  // Group main-window artwork only. Mini and dictation use the
                  // shared icon factory, so grouping it here would also preload
                  // shell icons in both windows. File-tree artwork stays lazy.
                  const normalized = id.replace(/\\/g, "/");
                  return (
                    /\/src\/shell\/(?:PanelTabMenuIcons|SidebarDestinationIcons|DetachedWindowIcons|SessionRowActionIcons)\.tsx$/.test(normalized)
                    || /\/src\/lib\/(?:customize|thread-summary|output-file)-source-icons\.tsx$/.test(normalized)
                  );
                },
                priority: 44,
              },
              { name: "terminal-vendor", test: /[\\/]node_modules[\\/](?:.*[\\/])?@xterm[\\/]/, priority: 45 },
            ],
          },
        },
      },
    },
  };
});
