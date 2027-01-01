import { mockWorkspaceEnvironment } from "./fixtures/http";
import { expect, Page, test } from "@playwright/test";

// The composer draft on Home owns its model selection and reads it over HTTP;
// the mock WebSocket alone leaves currentModel empty, so answer those requests here.
async function mockDraftHttp(page: Page) {
  await mockWorkspaceEnvironment(page);
  await page.route("**/api/workspace/browser-tree**", route => route.fulfill({ json: {
    workspace_root: "C:/Desktop/MiniCode", requested_path: ".", entries: [],
  } }));
  await page.route("**/api/workspace/git/status**", route => route.fulfill({ json: {
    is_git_repo: false, branch: "", files: [],
  } }));
  const model = "gpt-4";
  const selection = {
    provider: "custom", current_model: model, model, available_models: [model], models_source: "configured",
    available_model_options: [{ model, reasoning_effort_levels: ["low", "medium", "high"], default_reasoning_effort: "medium" }],
    effective_reasoning_effort: "medium", model_selection_mode: "default",
    default_model_selection: { provider: "custom", model, reasoning_effort: "medium", conversation_id: "", working_directory: "" },
    available_permission_modes: ["confirm", "auto", "bypass"], feature_flags: {}, composer_commands: [],
    config_version: "e2e-config", config_cwd: "",
  };
  await page.route("**/api/llm/draft-selection**", route => route.fulfill({ json: selection }));
  await page.route("**/api/thread-metadata/sections**", route => route.fulfill({ json: { sections: [] } }));
}

// 仿真 WebSocket 交互，模拟流式事件并拦截客户端发送的命令
async function mockCellWebSocket(page: Page) {
  await page.addInitScript(() => {
    const messages: string[] = [];
    localStorage.setItem("minicode.conversation.active-id", "conv-cells");
    const NativeWebSocket = window.WebSocket;

    // Mock the app-server transport while retaining Vite's real HMR connection.
    class MockWebSocket {
      static CONNECTING = 0;
      static OPEN = 1;
      static CLOSING = 2;
      static CLOSED = 3;
      CONNECTING = 0;
      OPEN = 1;
      CLOSING = 2;
      CLOSED = 3;

      readyState = 1;
      url = "";
      protocol = "";
      extensions = "";
      bufferedAmount = 0;
      binaryType: BinaryType = "blob";
      onopen: ((ev: Event) => void) | null = null;
      onclose: ((ev: CloseEvent) => void) | null = null;
      onmessage: ((ev: MessageEvent) => void) | null = null;
      onerror: ((ev: Event) => void) | null = null;

      listeners: Record<string, Function[]> = {};

      constructor(url: string, protocols?: string | string[]) {
        if (new URL(url, location.href).pathname !== "/ws") {
          return new NativeWebSocket(url, protocols) as unknown as MockWebSocket;
        }
        this.url = url;
        (window as any).__mockWs = this;
        (window as any).__mockWsMessages = messages;

        // 在 20ms 后自动触发成功握手事件以点亮 UI 连接指示灯
        setTimeout(() => {
          this.readyState = 1;
          const ev = new Event("open");
          this.onopen?.(ev);
          this.dispatchEvent(ev);
          
          this._receive({
            type: "conversation.list",
            conversations: [{ id: "conv-cells", title: "Cells", updated_at: "2026-07-11T00:00:00.000Z" }],
            active_conversation_id: "conv-cells",
            active_conversation: { id: "conv-cells", title: "Cells", updated_at: "2026-07-11T00:00:00.000Z", messages: [] },
          });
          this._receive({
            type: "llm.model.updated",
            model: "gpt-4",
            current_model: "gpt-4",
            available_models: ["gpt-4"],
            working_directory: "C:\\Desktop\\MiniCode",
          });
        }, 30);
      }

      addEventListener(type: string, handler: Function) {
        if (!this.listeners[type]) this.listeners[type] = [];
        this.listeners[type].push(handler);
      }

      removeEventListener(type: string, handler: Function) {
        if (!this.listeners[type]) return;
        this.listeners[type] = this.listeners[type].filter(h => h !== handler);
      }

      dispatchEvent(event: Event): boolean {
        const type = event.type;
        if (this.listeners[type]) {
          for (const handler of this.listeners[type]) {
            try {
              handler(event);
            } catch (e) {
              console.error(e);
            }
          }
        }
        return true;
      }

      send(data: string) {
        messages.push(data);
        const parsed = JSON.parse(data);
        if (parsed.type === "user_message") {
          setTimeout(() => {
            const conversation_id = parsed.conversation_id || "conv-cells";
            const run_id = `turn-${parsed.assistant_message_id}`;
            this._receive({ type: "agent.run.started", role: "main", status: "running", run_id, turn_id: run_id,
              conversation_id, message_id: parsed.assistant_message_id, started_at: Date.now() });
            this._receive({ type: "command.result", command: "user_message", level: "success", message: "",
              client_command_id: parsed.client_command_id, conversation_id,
              data: { admitted: true, conversation_id, run_id, user_message_id: parsed.user_message_id,
                assistant_message_id: parsed.assistant_message_id } });
          }, 0);
        }
        if (parsed.type === "session.sync" || parsed.type === "session.restore") {
          // The renderer only reports itself connected once the session
          // handshake is answered; this mirrors the canonical empty-session
          // snapshot (test/initial-session-sync.ts).
          const restore = parsed.type === "session.restore";
          const session = { active_conversation_id: "conv-cells", active_conversation: { id: "conv-cells", title: "Fixture chat", workspace_root: "C:/Desktop/MiniCode", transcript: [] }, active_stream_conversation_ids: [], selected_model: "gpt-4", workspace_root: "C:/Desktop/MiniCode" };
          setTimeout(() => {
            this._receive({
              type: restore ? "session.restored" : "session.synced",
              session_id: "e2e-session",
              synced: true,
              client_command_id: parsed.client_command_id,
              active_conversation_id: session.active_conversation_id,
              ...(restore ? { conversation: session.active_conversation, messages: [] } : {}),
              current_model: "gpt-4",
              model: "gpt-4",
              current_seq: 0,
              last_seq: 0,
              replayed_events: 0,
              event_log_gap: false,
              snapshot_required: false,
              cursor_reset: false,
              requested_last_seq: 0,
              session,
            });
          }, 0);
          return;
        }

        if (parsed.client_command_id) {
          setTimeout(() => this._receive({
            type: "client.command.ack",
            client_command_id: parsed.client_command_id,
            command_type: parsed.type,
            accepted: true,
          }), 0);
        }

        // 如果用户发送了消息，我们模拟下发带有 planning 活动和 tool/diff 的响应流
        if (parsed.type === "user_message") {
          const extendedToolChain = String(parsed.content || parsed.message || "").includes("完整工具链");
          const owner = {
            conversation_id: parsed.conversation_id || "conv-cells",
            message_id: parsed.assistant_message_id,
          };
          // 1. 在 10ms 时，首先下发流式开启包，建立 Assistant 消息
          setTimeout(() => {
            this._receive({
              type: "thinking_delta",
              content: "好的，让我来分析当前的前端渲染逻辑。",
              ...owner,
            });
          }, 10);

          // 2. 接着下发 planning progress 和 plan.update
          setTimeout(() => {
            this._receive({
              type: "agent.progress",
              id: "planning-step",
              stage: "planning",
              phase: "planning",
              visibility: "timeline",
              status: "running",
              message: "正在制定执行计划",
              ...owner,
            });
            
            this._receive({
              type: "turn.plan.updated",
              thread_id: owner.conversation_id,
              turn_id: `turn-${owner.message_id}`,
              plan: [
                { step: "Inspect frontend", status: "in_progress" },
                { step: "Refine rendering", status: "pending" }
              ],
              ...owner,
            });
          }, 50);

          setTimeout(() => {
            // 3. 模拟工具调用 (read_file) 过程
            this._receive({
              type: "tool_call",
              id: "read-readme",
              name: "read_file",
              args: { file_path: "README.md" },
              started_at: Date.now(),
              ...owner,
            });
            this._receive({
              type: "tool_call",
              id: "read-package",
              name: "read_file",
              args: { file_path: "package.json" },
              started_at: Date.now(),
              ...owner,
            });
          }, 90);

          setTimeout(() => {
            // 4. 模拟工具调用结果
            this._receive({
              type: "tool_result",
              id: "read-readme",
              summary: "1→# MiniCode\n2→Independent harness.\n\n[content_hash: readme-fixture]",
              content_preview: "# MiniCode\nIndependent harness.",
              display_summary: "已读取 README.md",
              result_kind: "file",
              evidence_type: "file",
              extraction_status: "ok",
              activity_kind: "fileRead",
              duration_ms: 150,
              ...owner,
            });
            this._receive({
              type: "tool_result",
              id: "read-package",
              summary: '1→{"name":"minicode-frontend"}\n\n[content_hash: package-fixture]',
              content_preview: "{\"name\":\"minicode-frontend\"}",
              display_summary: "已读取 package.json",
              result_kind: "file",
              evidence_type: "file",
              extraction_status: "ok",
              activity_kind: "fileRead",
              duration_ms: 120,
              ...owner,
            });

            if (extendedToolChain) {
              this._receive({
                type: "tool_call",
                id: "search-frontend",
                name: "search_files",
                args: { query: "ActivityCell", path: "frontend/src" },
                started_at: Date.now(),
                result_kind: "search",
                activity_kind: "workspaceSearch",
                ...owner,
              });
              this._receive({
                type: "tool_call",
                id: "fetch-docs",
                name: "web_fetch",
                args: { url: "https://example.com/minicode" },
                started_at: Date.now(),
                result_kind: "web",
                activity_kind: "webSearch",
                ...owner,
              });
              this._receive({
                type: "tool_call",
                id: "command-status",
                name: "run_command",
                args: { command: "git status --short" },
                started_at: Date.now(),
                result_kind: "command",
                activity_kind: "commandExecution",
                ...owner,
              });
            }

            // 5. 模拟文件修改产生 diff 的记录
            this._receive({
              type: "tool_call",
              id: "edit-app",
              name: "edit_file",
              args: { path: "src/App.tsx" },
              started_at: Date.now(),
              ...owner,
            });
          }, 130);

          if (extendedToolChain) {
            setTimeout(() => {
              this._receive({
                type: "tool_result",
                id: "search-frontend",
                summary: "frontend/src/chat/cells/ActivityCell.tsx:1:ActivityCell",
                content_preview: "frontend/src/chat/cells/ActivityCell.tsx:1:ActivityCell",
                display_summary: "已搜索 ActivityCell",
                result_kind: "search",
                activity_kind: "workspaceSearch",
                duration_ms: 90,
                ...owner,
              });
              this._receive({
                type: "tool_result",
                id: "fetch-docs",
                summary: "MiniCode harness rendering guide",
                content_preview: "MiniCode harness rendering guide",
                display_summary: "已获取网页",
                result_kind: "web",
                evidence_type: "fetched",
                extraction_status: "ok",
                activity_kind: "webSearch",
                source_url: "https://example.com/minicode",
                duration_ms: 110,
                ...owner,
              });
              this._receive({
                type: "tool_result",
                id: "command-status",
                summary: "?? frontend/src/chat/cells/ActivityCell.tsx",
                display_summary: "已运行命令 git status --short",
                result_kind: "command",
                activity_kind: "commandExecution",
                duration_ms: 130,
                ...owner,
              });
            }, 150);
          }

          setTimeout(() => {
            this._receive({
              type: "tool_result",
              id: "edit-app",
              summary: "Modified App.tsx",
              display_summary: "已修改 App.tsx",
              result_kind: "edit",
              evidence_type: "file",
              extraction_status: "ok",
              activity_kind: "fileChange",
              diff: {
                plus: 15,
                minus: 5,
                patch: [
                  "diff --git a/src/App.tsx b/src/App.tsx",
                  "--- a/src/App.tsx",
                  "+++ b/src/App.tsx",
                  "@@ -1,5 +1,15 @@",
                  "-import React from \"react\";",
                  "-export function App() {",
                  "-  return <main>deleted lines</main>;",
                  "-}",
                  "-export default App;",
                  "+import React, { useState } from \"react\";",
                  "+",
                  "+export function App() {",
                  "+  const [expanded, setExpanded] = useState(false);",
                  "+  return (",
                  "+    <main>",
                  "+      <h1>added lines</h1>",
                  "+      <button onClick={() => setExpanded(value => !value)}>",
                  "+        {expanded ? \"Collapse\" : \"Expand\"}",
                  "+      </button>",
                  "+      {expanded && <section>Updated workspace</section>}",
                  "+    </main>",
                  "+  );",
                  "+}",
                  "+export default App;",
                  "",
                ].join("\n"),
              },
              duration_ms: 200,
              ...owner,
            });

            this._receive({
              type: "tool_call",
              id: "edit-index",
              name: "edit_file",
              args: { path: "index.html" },
              started_at: Date.now(),
              ...owner,
            });
          }, 170);

          setTimeout(() => {
            if ((window as any).__suppressMockCompletion) return;
            this._receive({
              type: "tool_result",
              id: "edit-index",
              summary: "Modified index.html",
              display_summary: "已修改 index.html",
              result_kind: "edit",
              evidence_type: "file",
              extraction_status: "ok",
              activity_kind: "fileChange",
              diff: {
                plus: 3,
                minus: 1,
                patch: [
                  "diff --git a/index.html b/index.html",
                  "--- a/index.html",
                  "+++ b/index.html",
                  "@@ -1,1 +1,3 @@",
                  "-<html><body>Old welcome</body></html>",
                  "+<html>",
                  "+  <body>welcome text</body>",
                  "+</html>",
                  "",
                ].join("\n"),
              },
              duration_ms: 80,
              ...owner,
            });

            // 6. 结束流式，生成最终回答
            this._receive({
              type: "item.started",
              item: { id: "cell-answer", type: "agent_message", text: "", status: "in_progress", source: "model_final" },
              ...owner,
            });
            this._receive({
              type: "agent_message.delta",
              item_id: "cell-answer",
              delta: "我已经为您成功制定了计划并分析了当前结构。",
              ...owner,
            });
            this._receive({
              type: "item.completed",
              item: { id: "cell-answer", type: "agent_message", text: "我已经为您成功制定了计划并分析了当前结构。", status: "completed", source: "model_final" },
              ...owner,
            });

            this._receive({
              type: "done",
              status: "completed",
              usage: { input_tokens: 10, output_tokens: 15, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, input_includes_cache_read: false },
              ...owner,
            });
          }, 210);
        }
      }

      close() {
        this.readyState = 3;
        const ev = new Event("close");
        this.onclose?.(ev as CloseEvent);
        this.dispatchEvent(ev);
      }

      _receive(data: object) {
        const ev = new MessageEvent("message", { data: JSON.stringify(data) });
        this.onmessage?.(ev);
        this.dispatchEvent(ev);
      }
    }

    (window as any).WebSocket = MockWebSocket;
  });
}

async function expandWorkGroups(page: Page) {
  const toggles = page.locator('button.agent-loop-timeline-group-title[data-group-kind="work"]');
  await expect(toggles.first()).toBeVisible();
  for (const toggle of await toggles.all()) {
    if (await toggle.getAttribute("aria-expanded") === "false") await toggle.click();
  }
}

test.describe("MiniCode New Cell UI & Interactive Flow E2E Tests", () => {
  test.beforeEach(async ({ page }) => {
    // 1. 无死角精确匹配拦截所有以 /api/ 开头的网络请求
    await page.route(url => url.toString().includes("/api/"), async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ ok: true, status: "ok", available_models: ["gpt-4"] }),
      });
    });

    // 2. 强制设定不使用 legacy UI，确保必定渲染我们的新版 Cell UI
    await page.addInitScript(() => {
      localStorage.setItem("minicode.legacyMessageUi", "0");
    });
    await mockCellWebSocket(page);
    await mockDraftHttp(page);
  await page.goto("/", { waitUntil: "domcontentloaded" });
    await page.waitForFunction(() => Boolean((window as any).__mockWs));
    await expect.poll(() => page.evaluate(() => (window as any).__zustandStore?.getState().isConnected)).toBe(true);
    await expect.poll(() => page.evaluate(() => (window as any).__zustandStore?.getState().currentModel || "")).not.toBe("");
    await page.evaluate(() => document.fonts.ready);
  });

  test("replays the README tool group, plan snapshot and shortened file reference", async ({ page }) => {
    await page.setViewportSize({ width: 1600, height: 1100 });
    const filePath = "E:/记得日记/remember-diary/src/backup/backupService.native.ts";
    const fileRequests: string[] = [];
    await page.route(url => url.pathname.endsWith("/workspace/browser-preview"), async route => {
      const requested = new URL(route.request().url()).searchParams.get("path") || "";
      fileRequests.push(requested);
      await route.fulfill({ contentType: "application/json", body: JSON.stringify({
        path: filePath, file_name: "backupService.native.ts", kind: "code", media_type: "text/plain",
        content: "export const backupFormat = 'JSON';", content_hash: "readme-replay", has_native: false,
      }) });
    });
    await page.evaluate((filePath) => {
      const store = (window as any).__zustandStore;
      store.getState().setThemeMode("light");
      const messages = [{
        id: "readme-answer", role: "assistant", turnId: "readme-turn", content: "", runStartedAt: Date.now() - 3000, timestamp: Date.now(), artifacts: [], isStreaming: true,
        blocks: [
          { type: "text", itemId: "placeholder", source: "pending", content: "...", isStreaming: false },
          { type: "tool_call", record: { id: "read-backup", name: "read_file", args: { file_path: filePath }, status: "success", activityKind: "fileRead", outputPreview: "1→export const backupFormat = 'JSON';", startedAt: Date.now() } },
          { type: "tool_call", record: { id: "search-readme", name: "grep_files", args: { pattern: "WebDAV", path: "E:/记得日记/remember-diary" }, status: "running", activityKind: "workspaceSearch", startedAt: Date.now() } },
        ],
      }];
      store.setState({ conversationId: "conv-cells", workingDirectory: "E:/记得日记", messages, conversationMessages: { "conv-cells": messages }, isStreaming: true, viewMode: "normal" });
      (window as any).__mockWs._receive({ type: "turn.plan.updated", conversation_id: "conv-cells", thread_id: "conv-cells", turn_id: "readme-turn", message_id: "readme-answer", plan: [
        { step: "核对 README 与代码", status: "completed" }, { step: "更新 README", status: "in_progress" }, { step: "核实备份功能", status: "completed" },
      ] });
    }, filePath);
    await expandWorkGroups(page);
    const turn = page.locator('.agent-loop-turn[data-message-id="readme-answer"]');
    const summary = turn.locator(".agent-loop-process-summary-status-label");
    await expect(page.locator('.activity-cell[data-status="running"]')).toHaveCount(1);
    await expect(page.getByRole("status", { name: "处理中", exact: true })).toHaveCount(0);
    await expect(turn).toHaveAttribute("data-status", "running");
    await expect(summary).toHaveCount(0);
    await expect(page.locator(".thinking-cell").filter({ hasText: /^\.\.\.$/ })).toHaveCount(0);
    const progress = page.locator(".turn-plan-progress");
    const plan = progress.getByRole("button", { name: "第 2 / 3 步", exact: true });
    await expect(plan).toBeVisible();
    await expect(progress.getByRole("status")).toHaveText("第 2 / 3 步 · 更新 README");
    await expect(plan.locator(".turn-plan-ring")).toHaveAttribute("data-percent", "67");
    await plan.click();
    const steps = progress.getByRole("tooltip", { name: "当前计划", exact: true });
    await expect(steps).toBeVisible();
    await expect(steps.locator('.turn-plan-step[data-status="completed"]')).toHaveText(["核对 README 与代码", "核实备份功能"]);
    await expect(steps.locator('.turn-plan-step[data-status="in_progress"]')).toHaveText("更新 README");
    await page.screenshot({ path: test.info().outputPath("readme-replay-running.png"), fullPage: true });
    await page.evaluate(() => (window as any).__mockWs._receive({
      type: "tool_result", id: "search-readme", status: "success",
      summary: "(no matches)", activity_kind: "workspaceSearch", conversation_id: "conv-cells", message_id: "readme-answer",
    }));
    await expect(page.locator('.activity-cell[data-status="running"]')).toHaveCount(0);
    await expect(turn).toHaveAttribute("data-status", "running");
    await expect(summary).toHaveCount(0);
    const finalItemId = "readme-final";
    const owner = { conversation_id: "conv-cells", message_id: "readme-answer", turn_id: "readme-turn" };
    const finalText = "已核实备份使用 JSON，依据 `src/backup/backupService.native.ts`。";
    await page.evaluate(({ owner, finalItemId, finalText }) => {
      const socket = (window as any).__mockWs;
      socket._receive({ type: "item.started", ...owner,
        item: { id: finalItemId, type: "agent_message", text: "", status: "in_progress", source: "model_final" } });
      socket._receive({ type: "agent_message.delta", ...owner, item_id: finalItemId, delta: finalText });
    }, { owner, finalItemId, finalText });
    await expect(turn).toHaveAttribute("data-status", "running");
    await expect(summary).toHaveText(/^处理中，已用时 \d+秒$/);
    await expect(turn.getByText("已核实备份使用 JSON，依据", { exact: false })).toBeVisible();
    await page.screenshot({ path: test.info().outputPath("readme-replay-timed.png"), fullPage: true });
    await page.evaluate(({ owner, finalItemId, finalText }) => {
      const socket = (window as any).__mockWs;
      socket._receive({ type: "item.completed", ...owner,
        item: { id: finalItemId, type: "agent_message", text: finalText, status: "completed", source: "model_final" } });
      socket._receive({ type: "done", ...owner, status: "completed", duration_ms: 4_000, usage: {} });
    }, { owner, finalItemId, finalText });
    await expect(turn).toHaveAttribute("data-status", "completed");
    await expect(summary).toHaveText(/^用时 \d+秒$/);
    await expect(page.locator('.turn-plan-progress')).toHaveCount(0);
    const link = page.getByRole("button", { name: "src/backup/backupService.native.ts" });
    await expect(link).toHaveAttribute("title", filePath);
    await link.click();
    await expect.poll(() => fileRequests.length).toBe(1);
    expect(fileRequests[0].replace(/\\/g, "/")).toMatch(/remember-diary\/src\/backup\/backupService.native.ts$/);
    await expect(page.getByRole("tabpanel").filter({ hasText: "backupFormat" })).toBeVisible();
    await expect(page.getByText("无法加载文件", { exact: true })).toHaveCount(0);
    await expect(page.getByRole("tabpanel").filter({ hasText: "backupFormat" })).toContainText("export const backupFormat");
    await page.screenshot({ path: test.info().outputPath("readme-replay-file.png"), fullPage: true });
  });

  test("verifies inline plan progress and context routing", async ({ page }) => {
    await page.evaluate(() => {
      (window as any).__suppressMockCompletion = true;
    });
    const composer = page.locator('textarea, input[placeholder*="message" i], [contenteditable="true"]').first();
    await composer.fill("分析前端输出，不要修改文件");
    await composer.press("Enter");
    // Wait for the turn.plan.updated event for the admitted turn. Do not
    // replace its identity or inject a second plan directly into the store.
    const progress = page.locator(".turn-plan-progress");
    const planProgress = progress.getByRole("button", { name: "第 1 / 2 步", exact: true });
    await expect(planProgress).toBeVisible({ timeout: 8000 });
    await expect(progress.getByRole("status")).toHaveText("第 1 / 2 步 · Inspect frontend");
    await expect(planProgress.locator(".turn-plan-ring")).toHaveAttribute("data-percent", "0");
    await planProgress.click();
    const planRegion = progress.getByRole("tooltip", { name: "当前计划", exact: true });
    await expect(planRegion).toBeVisible();
    await expect(planProgress).toHaveAttribute("aria-expanded", "true");
    await expect(planRegion.getByText("Inspect frontend")).toBeVisible();
    await expect(planRegion.getByText("Refine rendering")).toBeVisible();

    await page.keyboard.press("Escape");
    await expect(planRegion).toBeHidden();
    await expect(planProgress).toHaveAttribute("aria-expanded", "false");
    await page.evaluate(() => (window as any).__zustandStore.getState().setRightStackTab("tasks"));
    await expect.poll(() => page.evaluate(() => (window as any).__zustandStore?.getState().rightStackTab)).toBe("tasks");
  });

  test("keeps commentary, individual edits and generated SVG previews in their owning surfaces", async ({ page }) => {
    await page.setViewportSize({ width: 1600, height: 1100 });
    const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="320" height="140"><rect width="320" height="140" rx="20" fill="#e8f0fe"/><text x="30" y="80" fill="#1765cc" font-size="24">MiniCode preview</text></svg>';
    let previewRequests = 0;
    let artifactRequests = 0;
    await page.route(/\/api\/workspace\/browser-preview/, async (route) => {
      previewRequests += 1;
      await route.fulfill({ json: {
        file_name: "diagram.svg", path: "output/diagram.svg", media_type: "image/svg+xml",
        kind: "code", size_bytes: svg.length, content: svg, has_native: true,
      } });
    });
    await page.route(/\/api\/workspace\/browser-raw/, (route) => route.fulfill({ contentType: "image/svg+xml", body: svg }));
    await page.route(/\/api\/artifacts\/raw/, async (route) => {
      artifactRequests += 1;
      await route.fulfill({ status: 404, json: { detail: "Workspace files are not artifacts" } });
    });
    await page.evaluate(() => {
      const store = (window as any).__zustandStore;
      const command = (id: string, value: string) => ({ type: "tool_call", record: {
        id, name: "run_command", args: { command: value }, status: "success",
        resultKind: "command", activityKind: "commandExecution", startedAt: 100, finishedAt: 200,
        stdoutPreview: "检查完成", exitCode: 0,
      } });
      const edit = (id: string, plus: number, minus: number, patch: string) => ({ type: "tool_call", record: {
        id, name: "apply_patch", args: { file_path: "src/chart.ts" }, status: "success",
        resultKind: "edit", activityKind: "fileChange", startedAt: 300, finishedAt: 400,
        diff: { plus, minus, patch },
      } });
      const messages = [
        { id: "user-layout", role: "user", content: "生成流程图并验证布局", artifacts: [], timestamp: 1 },
        {
          id: "assistant-layout", turnId: "turn-layout", role: "assistant", content: "流程图已生成，检查完成。",
          artifacts: [], timestamp: 100, completedAt: 874100, durationMs: 874000, isStreaming: false,
          replyAttachments: [{ path: "output/diagram.svg", size: 200, isImage: true }],
          blocks: [
            { type: "text", itemId: "commentary-a", source: "commentary", status: "completed", content: "先核对生成文件与预览入口。" },
            command("inspect", "git status --short"), command("inspect2", "npm run check"),
            { type: "text", itemId: "commentary-b", source: "commentary", status: "completed", content: "已找到 MIME 分类不一致，现在修复并验证。" },
            edit("edit-a", 1, 0, "--- a/src/chart.ts\n+++ b/src/chart.ts\n@@ -0,0 +1 @@\n+export const preview = true;"),
            edit("edit-b", 2, 1, "--- a/src/chart.ts\n+++ b/src/chart.ts\n@@ -1 +1,2 @@\n-export const preview = true;\n+export const preview = 'svg';\n+export const verified = true;"),
            command("verify", "npm test"),
            { type: "text", itemId: "answer-layout", source: "model_final", status: "completed", content: "流程图已生成，检查完成。" },
          ],
        },
      ];
      store.setState({
        messages, conversationId: "conv-cells", conversationMessages: { "conv-cells": messages },
        workingDirectory: "C:/Desktop/MiniCode", isStreaming: false, viewMode: "normal",
      });
      (window as any).__mockWs._receive({
        type: "turn.diff.updated", conversation_id: "conv-cells", thread_id: "conv-cells",
        turn_id: "turn-layout", message_id: "assistant-layout", revision: 2,
        diff: "diff --git a/src/chart.ts b/src/chart.ts\nnew file mode 100644\n--- /dev/null\n+++ b/src/chart.ts\n@@ -0,0 +1,2 @@\n+export const preview = 'svg';\n+export const verified = true;\n",
      });
    });
    await expect(page.getByText("先核对生成文件与预览入口。")).toBeHidden();
    await expect(page.getByRole("region", { name: "附件摘要" })).toHaveCount(0);
    const generatedFiles = page.locator('[aria-label="生成文件"]');
    const generatedSvg = generatedFiles.getByRole("button", { name: "diagram.svg", exact: true });
    await expect(generatedSvg).toBeVisible();
    await expect(generatedSvg.locator(".assistant-cell-output-file-size")).toHaveText("200 B");
    await page.screenshot({ path: test.info().outputPath("codex-layout-collapsed.png"), fullPage: true });
    await page.getByRole("button", { name: "展开处理步骤" }).click();
    await expect(page.getByText("先核对生成文件与预览入口。")).toBeVisible();
    await expect(page.getByRole("button", { name: "收起处理步骤", exact: true })).toHaveAttribute("aria-expanded", "true");
    await expandWorkGroups(page);
    const editRows = page.locator('[data-zone="work"] .activity-cell[data-activity-kind="fileChange"]');
    await expect(editRows).toHaveCount(2);
    const gap = await editRows.first().evaluate((element) => {
      const path = element.querySelector(".activity-cell-file-change-target")!.getBoundingClientRect();
      const stats = element.querySelector(".activity-cell-file-change-stats")!.getBoundingClientRect();
      return stats.left - path.right;
    });
    expect(gap).toBeLessThan(24);
    const expandEdit = editRows.first().getByRole("button", { name: "展开 src/chart.ts 的修改", exact: true });
    await expect(expandEdit).toHaveAttribute("aria-expanded", "false");
    await expandEdit.click();
    await expect(editRows.first().getByRole("button", { name: "收起 src/chart.ts 的修改", exact: true })).toHaveAttribute("aria-expanded", "true");
    await expect(editRows.last().getByRole("button", { name: "展开 src/chart.ts 的修改", exact: true })).toHaveAttribute("aria-expanded", "false");
    await expect(editRows.first().locator(".inline-diff")).toBeVisible();
    const patchHeader = editRows.first().locator(".activity-cell-change-card-header");
    await expect(patchHeader.getByRole("button", { name: "复制", exact: true })).toBeVisible();
    expect(await patchHeader.locator(".activity-cell-added").evaluate((node) => getComputedStyle(node).color))
      .not.toBe(await patchHeader.locator(".activity-cell-removed").evaluate((node) => getComputedStyle(node).color));
    await expect(page.locator('[data-zone="diff"] .diff-cell')).toHaveCount(1);
    await expect(page.locator('[data-zone="diff"] .diff-cell-header-stats')).toHaveText("+2-0");
    await page.screenshot({ path: test.info().outputPath("codex-layout-expanded.png"), fullPage: true });
    await generatedSvg.click();
    await expect(page.getByRole("img", { name: "diagram.svg" })).toBeVisible();
    await expect.poll(() => previewRequests).toBe(1);
    expect(artifactRequests).toBe(0);
    await expect.poll(() => page.getByRole("img", { name: "diagram.svg" }).evaluate((img: HTMLImageElement) => img.naturalWidth)).toBeGreaterThan(0);
    await page.screenshot({ path: test.info().outputPath("codex-layout-svg.png"), fullPage: true });
  });

  test("keeps file links aligned, tool panels compact and repeated diff updates stable", async ({ page }) => {
    await page.setViewportSize({ width: 1600, height: 1250 });
    await page.evaluate(() => {
      const store = (window as any).__zustandStore;
      store.getState().setThemeMode("light");
      const answer = "这是一个个人日记项目。根目录的 [Prompt.txt](C:/Desktop/MiniCode/Prompt.txt) 记录了产品愿景。\n\n## 技术栈\n\n| 层面 | 技术 |\n| --- | --- |\n| 框架 | React |\n| 语言 | TypeScript |";
      const messages = [{
        id: "surface-answer", role: "assistant", turnId: "surface-turn", artifacts: [],
        content: answer, timestamp: 100, completedAt: 58100, durationMs: 58000, isStreaming: false,
        blocks: [
          { type: "text", itemId: "surface-start", source: "commentary", status: "completed", content: "我先查看项目结构和内容。" },
          { type: "tool_call", record: {
            id: "surface-read", name: "read_file", args: { file_path: "README.md" },
            status: "success", startedAt: 200, resultKind: "file", activityKind: "fileRead",
            outputPreview: Array.from({ length: 32 }, (_, index) => `${index + 1}→${index === 0 ? '# 记得日记' : '记录生活，记住重要的人。数据默认只存本地。'}`).join("\n"),
          } },
          { type: "tool_call", record: {
            id: "surface-command", name: "run_command", args: { command: "npm run check -- --reporter=default" },
            status: "success", startedAt: 300, resultKind: "command", activityKind: "commandExecution",
            stdoutPreview: "TypeScript 检查通过。\n界面回归通过。", exitCode: 0,
          } },
          { type: "text", itemId: "surface-finding", source: "commentary", status: "completed", content: "已核对 README 和技术栈，正在检查文件修改。" },
          { type: "tool_call", record: {
            id: "surface-edit", name: "apply_patch", args: { file_path: "src/app.ts" },
            status: "success", startedAt: 400, resultKind: "edit", activityKind: "fileChange",
            diff: { plus: 3, minus: 1, patch: "--- a/src/app.ts\n+++ b/src/app.ts\n@@ -1 +1,3 @@\n-old\n+one\n+two\n+three\n" },
          } },
          { type: "text", itemId: "surface-final", source: "model_final", status: "completed", content: answer },
        ],
      }];
      store.setState({ messages, conversationId: "conv-cells", conversationMessages: { "conv-cells": messages }, workingDirectory: "C:/Desktop/MiniCode", isStreaming: false, viewMode: "normal" });
      (window as any).__mockWs._receive({
        type: "turn.diff.updated", conversation_id: "conv-cells", thread_id: "conv-cells",
        turn_id: "surface-turn", message_id: "surface-answer", revision: 1,
        diff: "diff --git a/src/app.ts b/src/app.ts\n--- a/src/app.ts\n+++ b/src/app.ts\n@@ -1 +1,3 @@\n-old\n+one\n+two\n+three\n",
      });
    });
    const fileLink = page.locator('.md-file-chip').filter({ hasText: "Prompt.txt" });
    const linkMetrics = await fileLink.evaluate((element) => {
      const icon = element.querySelector(".md-file-link-icon")!.getBoundingClientRect();
      const text = element.querySelector(".md-file-chip-name")!.getBoundingClientRect();
      const paragraph = element.closest("p")!;
      const proseRange = document.createRange();
      proseRange.selectNodeContents(paragraph.firstChild!);
      const labelRange = document.createRange();
      labelRange.selectNodeContents(element.querySelector(".md-file-chip-name")!);
      return { proseOffset: Math.abs(proseRange.getBoundingClientRect().bottom - labelRange.getBoundingClientRect().bottom), centerOffset: Math.abs(icon.y + icon.height / 2 - text.y - text.height / 2), height: element.getBoundingClientRect().height, display: getComputedStyle(element).display, iconContainerDisplay: getComputedStyle(element.querySelector(".md-inline-file-icon-container")!).display, decoration: getComputedStyle(element).textDecorationLine };
    });
    expect(linkMetrics.display).toBe("inline");
    expect(linkMetrics.iconContainerDisplay).toBe("inline-flex");
    expect(linkMetrics.decoration).toBe("none");
    expect(linkMetrics.centerOffset).toBeLessThanOrEqual(1);
    expect(linkMetrics.proseOffset).toBeLessThanOrEqual(1);
    expect(linkMetrics.height).toBeLessThan(30);
    await page.getByRole("button", { name: "展开处理步骤" }).click();
    const group = page.locator('button.agent-loop-timeline-group-title[data-group-kind="work"]').first();
    const processGap = await group.evaluate((element) => {
      const paragraph = document.querySelector('.thinking-cell-commentary p')!.getBoundingClientRect();
      return element.getBoundingClientRect().top - paragraph.bottom;
    });
    expect(processGap).toBeGreaterThanOrEqual(6);
    expect(processGap).toBeLessThanOrEqual(24);
    await expect(group).toHaveAttribute("aria-expanded", "false");
    await expandWorkGroups(page);
    await page.locator('[data-activity-kind="fileRead"]').getByRole("button", { name: "展开活动详情" }).click();
    await page.getByRole("button", { name: "展开命令详情" }).click();
    const panelMetrics = await page.locator('.exec-cell-expanded').evaluate((element) => {
      const style = getComputedStyle(element);
      const readOutput = document.querySelector('.activity-cell-inline-output')!;
      return { border: style.borderWidth, radius: style.borderRadius, padding: style.paddingTop, rail: getComputedStyle(readOutput, '::-webkit-scrollbar').width };
    });
    // Codex 509236.9d5822ab29.js wraps command output in rounded-lg (0.625rem).
    expect(panelMetrics).toEqual({ border: "1px", radius: "10px", padding: "0px", rail: "8px" });
    await expect(page.locator('.activity-cell-inline-output')).not.toContainText("→");
    await page.locator('[data-activity-kind="fileRead"] .activity-cell-expanded').screenshot({ path: test.info().outputPath("chat-read-panel.png") });
    await page.locator('[data-activity-kind="fileRead"]').getByRole("button", { name: "收起活动详情" }).click();
    await page.locator('.exec-cell-expanded').screenshot({ path: test.info().outputPath("chat-command-panel.png") });
    const appPatch = "diff --git a/src/app.ts b/src/app.ts\n--- a/src/app.ts\n+++ b/src/app.ts\n";
    const otherPatch = "diff --git a/notes.txt b/notes.txt\n--- a/notes.txt\n+++ b/notes.txt\n@@ -1 +1 @@\n-before\n+after\n";
    const updateDiff = (revision: number, diff: string) => page.evaluate(({ revision, diff }) => (window as any).__mockWs._receive({
      type: "turn.diff.updated", conversation_id: "conv-cells", thread_id: "conv-cells",
      turn_id: "surface-turn", message_id: "surface-answer", revision, diff,
    }), { revision, diff });
    // A single file owns the header. Only multi-file cards render per-file rows.
    for (const multiple of [false, true]) {
      if (multiple) await updateDiff(3, appPatch + "@@ -1 +1,3 @@\n-old\n+one\n+two\n+three\n" + otherPatch);
      await expect(page.locator('[data-zone="diff"] .diff-file-section')).toHaveCount(multiple ? 2 : 0);
      const selector = multiple ? '[data-zone="diff"] .diff-file-section:has([title="src/app.ts"])' : '[data-zone="diff"] .diff-cell-header-row';
      const row = page.locator(selector);
      const count = row.locator(".diff-cell-added");
      await expect(count).toHaveText("+3");
      const rowElement = await row.elementHandle();
      const countElement = await count.elementHandle();
      const animating = () => count.evaluate(element => element.getAnimations({ subtree: true }).some(animation => animation.playState === "running"));
      expect(await animating()).toBe(false);
      await updateDiff(multiple ? 4 : 2, appPatch + "@@ -1 +1,2 @@\n-old\n+one\n+two\n" + (multiple ? otherPatch : ""));
      await expect(count).toHaveText("+2");
      expect(await row.evaluate((current, previous) => current === previous, rowElement)).toBe(true);
      expect(await count.evaluate((current, previous) => current === previous, countElement)).toBe(true);
      expect(await animating()).toBe(false);
    }
    await page.getByText("已核对 README 和技术栈，正在检查文件修改。").click();
    await page.screenshot({ path: test.info().outputPath("chat-detail-light.png"), fullPage: true });
    await page.evaluate(() => (window as any).__zustandStore.getState().setThemeMode("dark"));
    await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
    await page.screenshot({ path: test.info().outputPath("chat-detail-dark.png"), fullPage: true });
  });

  test("verifies ActivityCell flat tool projection and inline read records", async ({ page }) => {
    await page.evaluate(() => {
      const state = (window as any).__zustandStore.getState();
      state.setCodeTextScale(14 / state.codeFontBase);
    });
    const composer = page.locator('textarea, input[placeholder*="message" i], [contenteditable="true"]').first();
    await composer.fill("分析前端输出，不要修改文件");
    await composer.press("Enter");

    // Completed activity is collapsed by default, like Codex Desktop.
    const activityHeader = page.getByRole("button", { name: "展开处理步骤" });
    await expect(activityHeader).toBeVisible({ timeout: 8000 });
    await expect(activityHeader).toHaveAttribute("aria-expanded", "false");

    // The work group expands independently; each Read/command/edit row keeps
    // its own disclosure panel so ordered records remain inspectable without
    // flooding the timeline.
    await activityHeader.click();
    const collapseActivity = page.getByRole("button", { name: "收起处理步骤" });
    await expect(collapseActivity).toHaveAttribute("aria-expanded", "true");

    const workGroup = page.locator('.agent-loop-timeline-group[data-group-kind="work"]');
    await expect(workGroup).toHaveCount(1);
    await expect(workGroup.getByRole("button", { name: "读取 · 编辑", exact: true })).toHaveCount(0);

    await expandWorkGroups(page);
    const readCells = page.locator('.activity-cell[data-activity-kind="fileRead"]');
    await expect(readCells).toHaveCount(2);
    const readReadme = readCells.nth(0);
    const readPackage = readCells.nth(1);
    await expect(readReadme.locator(".activity-cell-tool-detail-card")).toHaveCount(0);
    await expect(readPackage.locator(".activity-cell-tool-detail-card")).toHaveCount(0);
    await readReadme.getByRole("button", { name: "展开活动详情" }).click();
    await readPackage.getByRole("button", { name: "展开活动详情" }).click();
    await expect(readReadme.locator(".activity-cell-tool-detail-card")).toHaveCount(1);
    await expect(readPackage.locator(".activity-cell-tool-detail-card")).toHaveCount(1);
    await expect(readReadme.getByText("README.md").first()).toBeVisible();
    await expect(readPackage.getByText("package.json").first()).toBeVisible();
    await expect(readReadme.locator(".activity-cell-tool-detail-card")).toContainText("# MiniCode");
    await expect(readReadme.locator(".activity-cell-tool-detail-card")).not.toContainText("minicode-frontend");
    await expect(readPackage.locator(".activity-cell-tool-detail-card")).toContainText("minicode-frontend");
    await expect(readPackage.locator(".activity-cell-tool-detail-card")).not.toContainText("Independent harness");
    await expect(page.locator(".activity-cell-inline-records")).toHaveCount(0);

    const readPanelStyle = await readReadme.locator(".activity-cell-tool-expanded").evaluate((node) => {
      const style = getComputedStyle(node);
      const copy = getComputedStyle(node.querySelector(".activity-cell-inline-output")!);
      const row = getComputedStyle(node.closest(".activity-cell")!.querySelector(".activity-cell-main-button")!);
      return {
        borderLeftWidth: style.borderLeftWidth,
        borderTopWidth: style.borderTopWidth,
        borderRadius: style.borderRadius,
        boxShadow: style.boxShadow,
        copyFontSize: Number.parseFloat(copy.fontSize),
        rowFontSize: Number.parseFloat(row.fontSize),
      };
    });
    expect(readPanelStyle.borderLeftWidth).toBe("1px");
    expect(readPanelStyle.borderTopWidth).toBe("1px");
    expect(readPanelStyle.borderRadius).toBe("10px");
    expect(readPanelStyle.boxShadow).toBe("none");
    expect(readPanelStyle.copyFontSize).toBe(14);
    expect(readPanelStyle.rowFontSize).toBeGreaterThanOrEqual(14);
    await page.evaluate(() => {
      const state = (window as any).__zustandStore.getState();
      state.setCodeTextScale(18 / state.codeFontBase);
    });
    await expect(readReadme.locator(".activity-cell-inline-output")).toHaveCSS("font-size", "18px");
    await expect(readReadme.locator(".activity-cell-main-button"))
      .toHaveCSS("font-size", `${readPanelStyle.rowFontSize}px`);
    await page.evaluate(() => {
      const state = (window as any).__zustandStore.getState();
      state.setCodeTextScale(14 / state.codeFontBase);
    });
    await expect(readReadme.locator(".activity-cell-inline-output")).toHaveCSS("font-size", "14px");

    await page.evaluate(() => (window as any).__zustandStore.getState().setThemeMode("dark"));
    const darkReadPanelStyle = await readReadme.locator(".activity-cell-tool-expanded").evaluate((node) => {
      const panel = getComputedStyle(node);
      const output = getComputedStyle(node.querySelector(".activity-cell-inline-output")!);
      return {
        panelBorderLeftWidth: panel.borderLeftWidth,
        panelBorderTopWidth: panel.borderTopWidth,
        panelBoxShadow: panel.boxShadow,
        outputBorderWidth: output.borderWidth,
        outputBackground: output.backgroundColor,
      };
    });
    expect(darkReadPanelStyle.panelBorderLeftWidth).toBe("1px");
    expect(darkReadPanelStyle.panelBorderTopWidth).toBe("1px");
    expect(darkReadPanelStyle.panelBoxShadow).toBe("none");
    expect(darkReadPanelStyle.outputBorderWidth).toBe("0px");
    expect(darkReadPanelStyle.outputBackground).toBe("rgba(0, 0, 0, 0)");

    const firstEdit = page.locator('.activity-cell[data-activity-kind="fileChange"]').first();
    await firstEdit.getByRole("button", { name: "展开 src/App.tsx 的修改", exact: true }).click();
    await expect(firstEdit.locator(".activity-cell-change-card")).toHaveCount(1);
    await expect(firstEdit.locator(".inline-diff")).toBeVisible();
    await collapseActivity.click();
    await expect(readCells.locator(".activity-cell-tool-detail-card")).toHaveCount(0);
  });

  test("keeps one inline aggregate diff at the end of the process trace", async ({ page }) => {
    const workspacePreviewRequests: string[] = [];
    await page.route(/\/api\/workspace\/browser-preview/, async route => {
      const requestedPath = new URL(route.request().url()).searchParams.get("path") || "";
      workspacePreviewRequests.push(requestedPath);
      await route.fulfill({ json: {
        path: requestedPath, file_name: requestedPath.split(/[\\/]/).pop(), kind: "code", media_type: "text/plain",
        content: requestedPath.endsWith("index.html") ? "<p>workspace diff preview: index.html</p>" : `// workspace diff preview: ${requestedPath}`,
        content_hash: `preview-${requestedPath}`, has_native: false,
      } });
    });
    const composer = page.locator('textarea, input[placeholder*="message" i], [contenteditable="true"]').first();
    await composer.fill("分析前端输出，不要修改文件");
    await composer.press("Enter");

    const processToggle = page.getByRole("button", { name: "展开处理步骤" });
    await expect(processToggle).toBeVisible({ timeout: 8000 });
    await processToggle.click();
    const processArea = page.getByRole("region", { name: "Agent 处理进度" });
    const replyArea = page.getByRole("region", { name: "Agent 回复" });
    // File mutations remain chronological activity rows in the process trace.
    // The aggregate diff is the durable outcome rendered after the answer.
    const workGroup = processArea.locator('.agent-loop-timeline-group[data-group-kind="work"]');
    await expect(workGroup).toBeVisible();
    await expect(workGroup.getByRole("button", { name: "读取 · 编辑", exact: true })).toHaveCount(0);
    await expandWorkGroups(page);
    await expect(processArea.locator('.activity-cell[data-activity-kind="fileChange"]')).toHaveCount(2);
    await expect(processArea.locator(".diff-cell")).toHaveCount(0);
    await expect(replyArea.locator(".diff-cell")).toHaveCount(1);
    const outcome = page.locator('[data-zone="diff"]');
    await expect(outcome.locator(".diff-cell")).toHaveCount(1);
    await expect(outcome.getByText("已编辑 2 个文件")).toBeVisible();

    await expect(outcome.getByRole("button", { name: "src/App.tsx", exact: true })).toBeVisible();
    await expect(outcome.getByRole("button", { name: "index.html", exact: true })).toBeVisible();
    await expect(outcome.locator(".diff-file-section")).toHaveCount(2);
    // DiffCell renders direct file review buttons without inline disclosure toggles or bodies.
    const fileRowButtons = outcome.locator("button.diff-file-section-header");
    await expect(fileRowButtons).toHaveCount(2);
    await expect(outcome.locator(".inline-diff")).toHaveCount(0);
    await expect(outcome.locator(".inline-diff-line-added")).toHaveCount(0);
    await expect(outcome.getByRole("button", { name: "查看变更", exact: true })).toBeVisible();
    await expect(outcome.getByRole("button", { name: "撤销" })).toBeVisible();

    const firstFileRow = fileRowButtons.first();
    const measureFileRow = () => firstFileRow.evaluate(node => {
      const style = getComputedStyle(node);
      const rect = (selector: string) => {
        const value = node.querySelector(selector)!.getBoundingClientRect();
        return { x: value.x, y: value.y, width: value.width, height: value.height, right: value.right };
      };
      return { height: node.getBoundingClientRect().height, gap: style.gap,
        padding: [style.paddingTop, style.paddingRight, style.paddingBottom, style.paddingLeft],
        path: rect(".diff-cell-file-path"), stats: rect(".diff-cell-stats") };
    });
    await outcome.screenshot({ path: test.info().outputPath("aggregate-default.png"), animations: "disabled" });
    const defaultFileRow = await measureFileRow();
    expect(defaultFileRow.height).toBe(36);
    expect(defaultFileRow.gap).toBe("8px");
    expect(defaultFileRow.padding).toEqual(["4px", "12px", "4px", "12px"]);
    await firstFileRow.hover();
    await outcome.screenshot({ path: test.info().outputPath("aggregate-hover.png"), animations: "disabled" });
    const hoveredFileRow = await measureFileRow();
    expect(hoveredFileRow.height).toBe(defaultFileRow.height);
    expect(hoveredFileRow.gap).toBe(defaultFileRow.gap);
    expect(hoveredFileRow.padding).toEqual(defaultFileRow.padding);
    expect(hoveredFileRow.stats.x).toBe(defaultFileRow.stats.x);
    expect(hoveredFileRow.stats.right).toBe(defaultFileRow.stats.right);
    expect(hoveredFileRow.path.x).toBe(defaultFileRow.path.x);
    expect(hoveredFileRow.path.width).toBe(defaultFileRow.path.width);
    await test.info().attach("diff-row-geometry", { body: JSON.stringify({ defaultFileRow, hoveredFileRow,
      statsRightDelta: hoveredFileRow.stats.right - defaultFileRow.stats.right }, null, 2), contentType: "application/json" });
    await page.getByRole("button", { name: "收起处理步骤", exact: true }).focus();
    await page.mouse.move(0, 0);

    const outcomeStyle = await outcome.evaluate((node) => {
      const style = getComputedStyle(node);
      const title = getComputedStyle(node.querySelector(".diff-cell-title")!);
      const file = getComputedStyle(node.querySelector(".diff-cell-file-path")!);
      return {
        borderWidth: style.borderWidth,
        boxShadow: style.boxShadow,
        titleFontSize: Number.parseFloat(title.fontSize),
        fileFontSize: Number.parseFloat(file.fontSize),
      };
    });
    expect(outcomeStyle.borderWidth).toBe("0px");
    expect(outcomeStyle.boxShadow).toMatch(/0px 0px 0px 0\.5px$/);
    expect(outcomeStyle.titleFontSize).toBe(14);
    expect(outcomeStyle.fileFontSize).toBeGreaterThanOrEqual(14);

    await expect(outcome.locator(".diff-cell")).toHaveCount(1);
    await expect(processArea.locator(".diff-cell")).toHaveCount(0);

    const firstFilePath = outcome.getByRole("button", { name: "src/App.tsx", exact: true });
    const secondFilePath = outcome.getByRole("button", { name: "index.html", exact: true });
    const preview = page.locator(".diff-cell-hover-preview");
    const reviewSelection = () => page.evaluate(() => {
      const state = (window as any).__zustandStore.getState();
      return { path: state.diffReview?.selectedPath, tab: state.rightStackTab };
    });
    await secondFilePath.click();
    await expect.poll(reviewSelection).toEqual({ path: "index.html", tab: "diff" });
    await expect(preview).toHaveCount(0);
    await firstFileRow.locator(".diff-cell-stats").click();
    await expect.poll(reviewSelection).toEqual({ path: "src/App.tsx", tab: "diff" });
    await expect(preview).toHaveCount(0);

    const permanentTabState = (path: string) => page.evaluate(path => {
      const state = (window as any).__zustandStore.getState();
      const tab = state.workspaceFileTabs.find((value: any) => value.path === path);
      return tab ? { path: tab.path, owner: tab.owner.conversationId, cwd: tab.owner.executionCwd.replaceAll("\\", "/"),
        open: tab.open, preview: tab.isPreview, active: state.rightStackTab === `file:${tab.id}` } : null;
    }, path);
    await secondFilePath.click({ modifiers: ["Meta"] });
    await expect.poll(() => permanentTabState("index.html")).toEqual({ path: "index.html", owner: "conv-cells",
      cwd: "C:/Desktop/MiniCode", open: true, preview: false, active: true });
    await expect(preview).toHaveCount(0);
    await expect.poll(() => workspacePreviewRequests.some(path => path.replaceAll("\\", "/").endsWith("index.html"))).toBe(true);
    // An unpositioned HTML tab starts in a sandboxed preview. Check the actual
    // document, then use its own source toggle to inspect the fetched markup.
    const htmlFrame = page.getByTestId("file-viewer-html-preview");
    await expect(htmlFrame).toBeVisible();
    await expect(htmlFrame).toHaveAttribute("sandbox", "");
    await expect(htmlFrame.contentFrame().locator("p")).toHaveText("workspace diff preview: index.html");
    await page.getByRole("group", { name: "预览控件" }).getByRole("button", { name: "查看源代码" }).click();
    await expect(htmlFrame).toHaveCount(0);
    await expect(page.getByRole("tabpanel").locator(".mc-file-viewer-code")).toContainText("<p>workspace diff preview: index.html</p>");

    const isMac = await page.evaluate(() => navigator.platform.includes("Mac"));
    const beforeControl = await page.evaluate(() => {
      const state = (window as any).__zustandStore.getState();
      return { owner: state.conversationId, reviewPath: state.diffReview?.selectedPath, tab: state.rightStackTab, tabs: state.workspaceFileTabs };
    });
    await page.evaluate(() => {
      (window as any).__diffControlEvents = [];
      for (const type of ["click", "contextmenu"]) document.addEventListener(type, event => {
        const mouse = event as MouseEvent;
        (window as any).__diffControlEvents.push({ type, ctrl: mouse.ctrlKey, meta: mouse.metaKey,
          target: (event.target as Element).closest(".diff-file-section-header")?.getAttribute("aria-label") });
      }, true);
    });
    await firstFilePath.click({ modifiers: ["Control"] });
    const controlEvents = await page.evaluate(() => (window as any).__diffControlEvents);
    if (isMac) {
      // macOS translates Control + primary click to a contextmenu gesture without dispatching click.
      expect(controlEvents).toEqual([{ type: "contextmenu", ctrl: true, meta: false, target: "src/App.tsx" }]);
      expect(await page.evaluate(() => {
        const state = (window as any).__zustandStore.getState();
        return { owner: state.conversationId, reviewPath: state.diffReview?.selectedPath, tab: state.rightStackTab, tabs: state.workspaceFileTabs };
      })).toEqual(beforeControl);
      await expect(preview).toHaveCount(0);
      await page.keyboard.press("Escape");
      await firstFilePath.click({ modifiers: ["Meta"] });
    } else {
      expect(controlEvents).toEqual([{ type: "click", ctrl: true, meta: false, target: "src/App.tsx" }]);
    }
    await test.info().attach("diff-control-platform-events", { body: JSON.stringify({ isMac, controlEvents }, null, 2), contentType: "application/json" });
    await expect.poll(() => permanentTabState("src/App.tsx")).toEqual({ path: "src/App.tsx", owner: "conv-cells",
      cwd: "C:/Desktop/MiniCode", open: true, preview: false, active: true });
    await expect(preview).toHaveCount(0);
    await expect.poll(() => workspacePreviewRequests.some(path => path.replaceAll("\\", "/").endsWith("src/App.tsx"))).toBe(true);
    await expect(page.getByRole("tabpanel").filter({ hasText: "workspace diff preview: src/App.tsx" })).toBeVisible();
    const permanentIds = await page.evaluate(() => (window as any).__zustandStore.getState().workspaceFileTabs
      .filter((tab: any) => tab.owner.conversationId === "conv-cells").map((tab: any) => ({ id: tab.id, path: tab.path })));
    expect(permanentIds).toHaveLength(2);
    await secondFilePath.click({ modifiers: ["Meta"] });
    await expect.poll(() => permanentTabState("index.html")).toEqual({ path: "index.html", owner: "conv-cells",
      cwd: "C:/Desktop/MiniCode", open: true, preview: false, active: true });
    expect(await page.evaluate(() => (window as any).__zustandStore.getState().workspaceFileTabs
      .filter((tab: any) => tab.owner.conversationId === "conv-cells").map((tab: any) => ({ id: tab.id, path: tab.path })))).toEqual(permanentIds);

    // Real keyboard navigation must retain immediate focus previews on file review buttons.
    await page.mouse.move(0, 0);
    await outcome.getByRole("button", { name: "查看变更", exact: true }).focus();
    await page.keyboard.press("Tab");
    await expect(firstFilePath).toBeFocused();
    await expect(preview).toBeVisible();
    await expect(preview).toHaveAttribute("aria-label", "src/App.tsx");
    await page.keyboard.press("Enter");
    await expect.poll(reviewSelection).toEqual({ path: "src/App.tsx", tab: "diff" });
    await expect(preview).toHaveCount(0);
    await page.keyboard.press("Tab");
    await expect(secondFilePath).toBeFocused();
    await expect(preview).toBeVisible();
    await expect(preview).toHaveAttribute("aria-label", "index.html");
    await page.keyboard.press("Space");
    await expect.poll(reviewSelection).toEqual({ path: "index.html", tab: "diff" });
    await expect(preview).toHaveCount(0);

    // Pointer hover remains delayed, and clicking inside the portal still opens its selected file.
    await page.getByRole("button", { name: "收起处理步骤", exact: true }).focus();
    await page.mouse.move(0, 0);
    const hoverStartedAt = Date.now();
    await firstFileRow.hover();
    await expect(preview).toHaveCount(0);
    await expect(preview).toBeVisible({ timeout: 2000 });
    expect(Date.now() - hoverStartedAt).toBeGreaterThanOrEqual(700);
    await preview.locator(".diff-cell-hover-header > span").first().click();
    await expect.poll(reviewSelection).toEqual({ path: "src/App.tsx", tab: "diff" });
    await expect(preview).toHaveCount(0);
    await test.info().attach("diff-interaction-state", { body: JSON.stringify({ permanentIds, workspacePreviewRequests,
      review: await reviewSelection(), fileRowButtonCount: await fileRowButtons.count() }, null, 2), contentType: "application/json" });
  });

  test("truncates long tool and command search summaries without hiding their targets or toggles", async ({ page }) => {
    await page.setViewportSize({ width: 980, height: 820 });
    const query = "searchTarget".repeat(16);
    await page.evaluate(query => {
      const store = (window as any).__zustandStore;
      const path = "frontend/src";
      const command = "rg " + query + " " + path;
      const messages = [{
        id: "long-search", role: "assistant", turnId: "long-search-turn", content: "", timestamp: Date.now(), artifacts: [], isStreaming: true,
        blocks: [
          { type: "tool_call", record: {
            id: "tool-search", name: "search_files", args: { query, path }, status: "success", startedAt: 100,
            activityKind: "workspaceSearch", resultKind: "search", outputPreview: "1 match",
          } },
          { type: "tool_call", record: {
            id: "exec-search", name: "run_command", args: { command }, status: "running", startedAt: Date.now(),
            activityKind: "commandExecution", resultKind: "command", commandActions: [{ type: "search", command, query, path }],
          } },
        ],
      }];
      store.setState({ messages, conversationId: "conv-cells", conversationMessages: { "conv-cells": messages }, isStreaming: true, viewMode: "normal" });
    }, query);
    await expandWorkGroups(page);
    for (const selector of [".activity-cell-name", ".exec-cell-title"]) {
      const label = page.locator(".process-line-summary > " + selector);
      await expect(label).toContainText(query);
      await expect(label).toHaveAttribute("title", new RegExp(query));
      const metrics = await label.evaluate(node => {
        const style = getComputedStyle(node);
        const button = node.closest("button")!;
        const toggle = button.querySelector(".activity-cell-toggle, .exec-cell-toggle")!.getBoundingClientRect();
        return { overflow: style.textOverflow, whiteSpace: style.whiteSpace, truncated: node.scrollWidth > node.clientWidth,
          fits: node.getBoundingClientRect().right <= toggle.left && toggle.right <= button.getBoundingClientRect().right + 1 };
      });
      expect.soft(metrics).toEqual({ overflow: "ellipsis", whiteSpace: "nowrap", truncated: true, fits: true });
    }
    await page.locator('.agent-loop-turn[data-message-id="long-search"]').screenshot({ path: test.info().outputPath("long-search.png"), animations: "disabled" });
    await page.getByRole("button", { name: "展开活动详情" }).click();
    await expect(page.locator(".activity-cell-expanded")).toContainText("1 match");
    await page.getByRole("button", { name: "展开命令详情" }).click();
    await expect(page.locator(".exec-cell-output-command")).toContainText(query);
  });

  test("projects Search, Fetch, and git status in one ordered expandable tool stream", async ({ page }) => {
    const composer = page.locator('textarea, input[placeholder*="message" i], [contenteditable="true"]').first();
    await composer.fill("验证完整工具链投影");
    await composer.press("Enter");

    const processToggle = page.getByRole("button", { name: "展开处理步骤" });
    await expect(processToggle).toBeVisible({ timeout: 8000 });
    await processToggle.click();

    const workGroup = page.locator('.agent-loop-timeline-group[data-group-kind="work"]');
    await expect(workGroup).toHaveCount(1);
    await expect(workGroup.getByRole("button", { name: "读取 · 搜索 · 读取网页 · 运行 · 编辑", exact: true })).toHaveCount(0);

    await expandWorkGroups(page);
    const searchCell = page.locator('.activity-cell[data-activity-kind="workspaceSearch"]');
    await expect(searchCell).toHaveCount(1);
    await searchCell.getByRole("button", { name: "展开活动详情" }).click();
    await expect(searchCell.locator(".activity-cell-tool-detail-card")).toHaveCount(1);
    await expect(page.locator('.activity-cell[data-activity-kind="fileRead"]')).toHaveCount(2);
    await expect(searchCell.locator(".activity-cell-name")).toHaveText("已在 frontend/src 中搜索“ActivityCell”");
    await expect(searchCell).toContainText("ActivityCell");

    const fetchCell = page.locator('.activity-cell[data-activity-kind="webSearch"]');
    await expect(fetchCell).toHaveCount(1);
    await fetchCell.getByRole("button", { name: "展开活动详情" }).click();
    await expect(fetchCell.locator(".activity-cell-tool-detail-card")).toHaveCount(1);
    await expect(fetchCell).toContainText("https://example.com/minicode");
    await expect(fetchCell).toContainText("MiniCode harness rendering guide");

    const commandCell = page.locator('.exec-cell[data-status="success"]');
    await expect(commandCell).toHaveCount(1);
    await commandCell.getByRole("button", { name: "展开命令详情" }).click();
    await expect(commandCell.locator(".exec-cell-expanded")).toBeVisible();
    await expect(commandCell).toContainText("git status --short");
    await expect(commandCell).toContainText("frontend/src/chat/cells/ActivityCell.tsx");

    const order = await page.evaluate(() => [...document.querySelectorAll(".agent-loop-process-cell")]
      .map((node) => (node.querySelector(".exec-cell") ? "exec-cell" : node.querySelector("[data-activity-kind]")?.getAttribute("data-activity-kind") || node.className))
      .filter(Boolean));
    expect(order.findIndex((value) => value.includes("workspaceSearch"))).toBeLessThan(order.findIndex((value) => value.includes("webSearch")));
    expect(order.findIndex((value) => value.includes("webSearch"))).toBeLessThan(order.findIndex((value) => value.includes("exec-cell")));
  });
});
