import { defineConfig } from "/Volumes/D/MiniCode/frontend/node_modules/vitest/dist/config.js";
export default defineConfig({
  root: "/Volumes/D/MiniCode/frontend",
  resolve: { alias: { "@": "/Volumes/D/MiniCode/frontend/src.v2", "react": "/Volumes/D/MiniCode/frontend/node_modules/react" } },
  test: {
    include: ["../output/parity-audit-2026-12-05-full-callchain-5fa09208/backend-core/probe_command_path_labels.test.tsx"],
    environment: "jsdom",
    setupFiles: ["/Volumes/D/MiniCode/frontend/test/setup-browser.ts"],
    execArgv: ["--no-experimental-webstorage"],
    testTimeout: 10000,
  },
});
