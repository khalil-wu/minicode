import { mockWorkspaceEnvironment } from "./fixtures/http";
import { expect, Page, test } from "@playwright/test";

// The composer draft on Home owns its model selection and reads it over HTTP;
// the mock WebSocket alone leaves currentModel empty, so answer those requests here.
async function mockDraftHttp(page: Page) {
  await mockWorkspaceEnvironment(page);
  const model = "gpt-5";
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

const workspacePath = "C:\\Desktop\\MiniCode";
const readmePath = `${workspacePath}\\README.md`;

async function mockDesktopWorkbench(page: Page) {
  await page.addInitScript(({ workspacePath, readmePath }) => {
    localStorage.clear();
    localStorage.setItem("minicode.conversation.active-id", "conv-workbench");
    const sentMessages: string[] = [];

    (window as any).__MINICODE_RUNTIME__ = {
      apiBaseUrl: "",
      wsBaseUrl: "",
      runtimeToken: "test-token",
      desktop: {
        taskPresence: {
          update: async () => undefined,
          clear: async () => undefined,
        },
        platformInfo: { isDesktop: true, platform: "win32", arch: "x64" },
        windowControls: {
          minimize: async () => undefined,
          maximize: async () => undefined,
          close: async () => undefined,
          onStateChanged: () => () => {},
          getState: async () => ({ isMaximized: false, isFocused: true, isFullScreen: false, zoomFactor: 1 }),
          onAppearanceChanged: () => () => {},
          setAppearance: async () => ({ opaque: false }),
          captureUnloadIntent: () => null,
          resumeUnload: async () => true,
        },
        menu: { setState: async () => {}, popup: async () => {}, execute: async () => true },
        pets: {
          onActionRequested: () => () => {}, onStateChanged: () => () => {}, publishActivity: async () => {}, completeAction: async () => {},
          getState: async () => ({ pets: [], selectedPetId: null, size: 96, petVisible: false, miniOpen: false,
            petDirectory: "", reducedMotion: false, mutedConversationIds: [], activity: { tasks: [] }, issues: [] }),
          update: async () => {},
        },
        hideNotifications: async () => {},
        preferences: {
          initializeSidebarWidth: () => ({ width: 340 }),
          get: async () => ({ localeOverride: "zh-CN", systemLocale: "zh-CN" }),
          set: async (patch: object) => ({ localeOverride: "zh-CN", systemLocale: "zh-CN", ...patch }),
          onChanged: () => () => {},
        },
        notify: async () => undefined,
        onDeepLink: () => () => undefined,
        pickDirectory: async () => workspacePath,
        pickWorkspaceDirectory: async () => workspacePath,
        trustWorkspace: async (path: string) => path,
        openExternal: async () => undefined,
        revealPath: async () => undefined,
        diagnostics: { export: async () => ({ ok: true }) },
        fs: {
          listTree: async (path: string) => ({
            workspaceRoot: workspacePath,
            requestedPath: path,
            entries: path === workspacePath
              ? [
                  { name: "README.md", path: readmePath, isDirectory: false, sizeBytes: 128 },
                  { name: "frontend", path: `${workspacePath}\\frontend`, isDirectory: true },
                ]
              : [],
          }),
          searchFiles: async () => [{ name: "README.md", path: readmePath, kind: "file", score: 1 }],
          searchFilesByKind: async () => [{ name: "README.md", path: readmePath, kind: "file", score: 1 }],
          readFile: async () => ({
            path: readmePath,
            content: "# MiniCode\n\nLocal AI coding workbench.\n",
            contentHash: "readme-hash",
            sizeBytes: 40,
          }),
          writeFile: async () => undefined,
          compareWriteFile: async (_path: string, _hash: string, content: string) => ({
            path: readmePath,
            content,
            contentHash: "readme-hash-next",
          }),
          createDirectory: async () => undefined,
          renamePath: async () => undefined,
          deletePath: async () => undefined,
        },
        pty: {
          spawn: async () => ({ sessionId: "pty-1", shell: "powershell", cwd: workspacePath }),
          write: async () => undefined,
          resize: async () => undefined,
          kill: async () => undefined,
          list: async () => [],
          onData: () => undefined,
          onExit: () => undefined,
        },
        env: {
          detect: async () => ({ git: true, python: true, node: true, docker: false, ollama: false, home: "C:\\Users\\ago" }),
        },
        browser: {
          discover: async () => ({ status: "connected", endpoint: "", browser: "Chrome", protocolVersion: "1", userAgent: "", webSocketDebuggerUrl: "", targets: [] }),
          captureScreenshot: async () => ({ endpoint: "", targetId: "", title: "", url: "", mimeType: "image/png", data: "", capturedAt: Date.now() }),
          navigate: async () => undefined,
          click: async () => undefined,
          type: async () => undefined,
        },
        embeddedBrowser: {
          create: async ({ id, url }: { id: string; url: string }) => ({ id, url, title: "", loading: false }),
          list: async () => [],
          activate: async () => true,
          setBounds: async () => true,
          navigate: async ({ id, url }: { id: string; url: string }) => ({ id, url, title: "", loading: false }),
          runAction: async () => true,
          inspect: async () => ({ entries: [] }),
          getSettings: async () => ({ downloadPolicy: "ask", permissions: {} }),
          setSettings: async () => ({ downloadPolicy: "ask", permissions: {} }),
          clearSiteData: async () => true,
          close: async () => true,
          onEvent: () => () => undefined,
        },
      },
    };

    class MockWebSocket extends EventTarget {
      static CONNECTING = 0;
      static OPEN = 1;
      static CLOSING = 2;
      static CLOSED = 3;
      CONNECTING = 0;
      OPEN = 1;
      CLOSING = 2;
      CLOSED = 3;

      readyState = 1;
      url: string;
      protocol = "";
      extensions = "";
      bufferedAmount = 0;
      binaryType: BinaryType = "blob";
      onopen: ((ev: Event) => void) | null = null;
      onclose: ((ev: CloseEvent) => void) | null = null;
      onmessage: ((ev: MessageEvent) => void) | null = null;
      onerror: ((ev: Event) => void) | null = null;
      activeConversationId = "conv-workbench";
      conversationInventory = new Map<string, any>([["conv-workbench", {
        id: "conv-workbench", title: "Workbench", updated_at: "2026-06-15T00:00:00.000Z",
        workspace_root: "C:/Desktop/MiniCode", worktree_path: "", git_isolated: false,
      }]]);

      constructor(url: string) {
        super();
        this.url = url;
        (window as any).__mockWs = this;
        (window as any).__mockWsMessages = sentMessages;

        setTimeout(() => {
          const ev = new Event("open");
          this.onopen?.(ev);
          this.dispatchEvent(ev);
          this._receive({
            type: "conversation.list",
            conversations: [
              {
                id: "conv-workbench",
                title: "Workbench",
                updated_at: "2026-06-15T00:00:00.000Z",
              },
            ],
            active_conversation_id: "conv-workbench",
            active_conversation: {
              id: "conv-workbench",
              title: "Workbench",
              updated_at: "2026-06-15T00:00:00.000Z",
              messages: [],
            },
          });
          this._receive({
            type: "llm.model.updated",
            model: "gpt-5",
            current_model: "gpt-5",
            available_models: ["gpt-5"],
          });
        }, 20);
      }

      send(data: string) {
        sentMessages.push(data);
        const parsed = JSON.parse(data);
        if (parsed.type === "user_message") {
          setTimeout(() => {
            const conversation_id = parsed.conversation_id || "conv-workbench";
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
          const session = { active_conversation_id: "conv-workbench", active_conversation: { id: "conv-workbench", title: "Fixture chat", workspace_root: "C:/Desktop/MiniCode", transcript: [] }, active_stream_conversation_ids: [], selected_model: "gpt-5", workspace_root: "C:/Desktop/MiniCode" };
          setTimeout(() => {
            this._receive({
              type: restore ? "session.restored" : "session.synced",
              session_id: "e2e-session",
              synced: true,
              client_command_id: parsed.client_command_id,
              active_conversation_id: session.active_conversation_id,
              ...(restore ? { conversation: session.active_conversation, messages: [] } : {}),
              current_model: "gpt-5",
              model: "gpt-5",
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
          setTimeout(() => {
            this._receive({
              type: "client.command.ack",
              client_command_id: parsed.client_command_id,
              command_type: parsed.type,
            });
          }, 0);
        }
        if (parsed.type === "conversation.create") {
          setTimeout(() => {
            const conversation = {
              id: parsed.conversation_id, title: parsed.title,
              updated_at: "2026-06-15T00:00:00.000Z", workspace_root: parsed.workspace_root,
              execution_cwd: parsed.workspace_root, worktree_path: "", git_isolated: false,
            };
            this.conversationInventory.set(conversation.id, conversation);
            this._receive({ type: "conversation.list", conversations: [...this.conversationInventory.values()],
              active_conversation_id: this.activeConversationId });
            this._receive({ type: "command.result", command: "conversation.create", level: "success", message: "Conversation created.",
              client_command_id: parsed.client_command_id, conversation_id: conversation.id,
              data: { conversation_id: conversation.id, workspace_root: conversation.workspace_root,
                execution_cwd: conversation.execution_cwd, conversation_type: "main", created: true, activated: false } });
          }, 0);
          return;
        }
        if (parsed.type === "llm.model.set") {
          setTimeout(() => {
            this._receive({ type: "llm.model.updated", conversation_id: parsed.conversation_id,
              model: "gpt-5", current_model: "gpt-5", available_models: ["gpt-5"] });
            this._receive({ type: "command.result", command: "model.set", level: "success", message: "",
              client_command_id: parsed.client_command_id, conversation_id: parsed.conversation_id,
              data: { conversation_id: parsed.conversation_id, model: "gpt-5" } });
          }, 0);
          return;
        }
        if (parsed.type === "conversation.switch") {
          setTimeout(() => {
            const conversation = this.conversationInventory.get(parsed.conversation_id)!;
            this.activeConversationId = conversation.id;
            this._receive({ type: "conversation.switched", conversation_id: conversation.id,
              client_command_id: parsed.client_command_id, client_command_type: "conversation.switch",
              conversation: { ...conversation, messages: [] }, is_hydrating: false });
          }, 0);
          return;
        }
        if (parsed.type === "conversation.truncate") {
          setTimeout(() => {
            this._receive({
              type: "command.result",
              command: "conversation.truncate",
              level: "success",
              message: "Conversation truncated",
              data: { client_command_id: parsed.client_command_id },
            });
          }, 0);
          return;
        }
        if (parsed.type === "workspace.set") {
          setTimeout(() => {
            this.activeConversationId = "conv-new-project";
            this.conversationInventory.set("conv-new-project", {
              id: "conv-new-project", title: "New chat", updated_at: "2026-06-15T00:00:00.000Z",
              workspace_root: parsed.path, execution_cwd: parsed.path, worktree_path: "", git_isolated: false,
            });
            this._receive({
              type: "conversation.switched",
              conversation_id: "conv-new-project",
              conversation: {
                id: "conv-new-project",
                title: "New chat",
                updated_at: "2026-06-15T00:00:00.000Z",
                workspace_root: parsed.path,
                worktree_path: "",
                git_isolated: false,
                messages: [],
              },
              is_hydrating: false,
            });
            this._receive({
              type: "command.result", command: "workspace.set", level: "success", message: "Conversation created.",
              data: { client_command_id: parsed.client_command_id, conversation_id: "conv-new-project", workspace_root: parsed.path },
            });
          }, 10);
          return;
        }
        if (parsed.type !== "user_message") return;
        const owner = {
          conversation_id: parsed.conversation_id || "conv-workbench",
          message_id: parsed.assistant_message_id,
        };

        setTimeout(() => {
          this._receive({ type: "thinking_delta", content: "Inspecting README before editing.", ...owner });
          this._receive({
            type: "tool_call",
            id: "read-readme",
            name: "read_file",
            args: { path: "README.md" },
            input_summary: "README.md",
            started_at: Date.now(),
            ...owner,
          });
        }, 20);
        setTimeout(() => {
          this._receive({
            type: "tool_result",
            id: "read-readme",
            summary: "Read README.md",
            display_summary: "Read README.md",
            result_kind: "file",
            evidence_type: "file",
            extraction_status: "ok",
            activity_kind: "fileRead",
            ...owner,
          });
          this._receive({
            type: "tool_call",
            id: "edit-readme",
            name: "edit_file",
            args: { path: "README.md" },
            input_summary: "README.md",
            started_at: Date.now(),
            ...owner,
          });
        }, 60);
        setTimeout(() => {
          this._receive({
            type: "tool_result",
            id: "edit-readme",
            summary: "Modified README.md",
            display_summary: "Modified README.md",
            result_kind: "edit",
            evidence_type: "file",
            extraction_status: "ok",
            activity_kind: "fileChange",
            diff: {
              plus: 1,
              minus: 0,
              patch: "@@ -1,2 +1,3 @@\n # MiniCode\n+Private beta ready\n",
            },
            ...owner,
          });
          this._receive({
            type: "item.started",
            item: { id: "workbench-answer", type: "agent_message", source: "model_final" },
            ...owner,
          });
          this._receive({
            type: "agent_message.delta",
            item_id: "workbench-answer",
            delta: "Done. I updated README.md in the selected workspace.",
            ...owner,
          });
          this._receive({
            type: "item.completed",
            item: {
              id: "workbench-answer",
              type: "agent_message",
              text: "Done. I updated README.md in the selected workspace.",
              status: "completed",
            },
            ...owner,
          });
          this._receive({
            type: "done",
            status: "completed",
            usage: {
              input_tokens: 12,
              output_tokens: 10,
              cache_creation_input_tokens: 0,
              cache_read_input_tokens: 0,
              input_includes_cache_read: false,
            },
            ...owner,
          });
        }, 100);
      }

      close() {
        this.readyState = 3;
      }

      _receive(data: object) {
        const ev = new MessageEvent("message", { data: JSON.stringify(data) });
        this.onmessage?.(ev);
        this.dispatchEvent(ev);
      }
    }

    (window as any).WebSocket = MockWebSocket;
  }, { workspacePath, readmePath });

  await page.route("**/api/workspace/git/worktree?**", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        current_path: workspacePath,
        current_branch: "main",
        is_worktree: false,
        worktree_count: 0,
        worktrees: [],
      }),
    });
  });
  await page.route("**/api/**", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ ok: true }),
    });
  });
}

async function openApp(page: Page) {
  page.on("console", message => { if (message.type() === "error") console.error(`[workbench renderer] ${message.text()}`); });
  await mockDraftHttp(page);
  await page.goto("/", { waitUntil: "domcontentloaded" });
  await page.waitForFunction(() => Boolean((window as any).__mockWs));
  await expect.poll(() => page.evaluate(() => (window as any).__zustandStore?.getState().isConnected)).toBe(true);
  await expect.poll(() => page.evaluate(() => (window as any).__zustandStore?.getState().currentModel || "")).toBe("gpt-5");
}

const sentPayloads = (page: Page) =>
  page.evaluate(() => ((window as any).__mockWsMessages ?? []).map((raw: string) => JSON.parse(raw)));

test.describe("Workbench workspace and chat continuity", () => {
  test.beforeEach(async ({ page }) => {
    await mockDesktopWorkbench(page);
    await openApp(page);
  });

  test("Open folder creates a new conversation before the next agent turn", async ({ page }) => {
    await page.evaluate(() => {
      const store = (window as any).__zustandStore;
      const messages = [{ id: "old-user", role: "user", content: "Keep Alpha history", timestamp: 1, blocks: [], artifacts: [] }];
      store.setState({ workingDirectory: "C:/Alpha", messages, conversations: [{ id: "conv-workbench", title: "Alpha", workspaceRoot: "C:/Alpha", updatedAt: "2026-06-15T00:00:00Z" }] });
      (window as any).__mockWs.conversationInventory.set("conv-workbench", {
        id: "conv-workbench", title: "Alpha", workspace_root: "C:/Alpha", updated_at: "2026-06-15T00:00:00Z",
      });
    });
    await page.evaluate(() => window.dispatchEvent(new Event("open-import-modal")));

    await expect.poll(() => page.evaluate(() => (window as any).__zustandStore?.getState().workingDirectory)).toBe(workspacePath);
    await expect.poll(() => page.evaluate(() => (window as any).__zustandStore?.getState().appMode)).toBe("code");
    await expect.poll(() => page.evaluate(() => (window as any).__zustandStore?.getState().conversationId)).toBe("conv-new-project");
    expect(await page.evaluate(() => {
      const state = (window as any).__zustandStore.getState();
      return { root: state.conversations.find((item: any) => item.id === "conv-workbench")?.workspaceRoot, history: state.conversationMessages["conv-workbench"]?.[0]?.content, count: state.messages.length };
    })).toEqual({ root: "C:/Alpha", history: "Keep Alpha history", count: 0 });
    // Explorer lives in a child WebContentsView. The real tree and its file click are exercised
    // in electron-code-workspace.spec.ts. This web fixture has no native VS Code bridge.
    const host = page.locator('[data-source-workbench="vscode"]');
    await expect(host).toBeVisible();
    await expect(host).toHaveAttribute("data-source-status", "unavailable");
    await expect(host.getByRole("status")).toContainText("完整 VS Code 工作台尚未准备就绪");
    await page.getByRole("button", { name: "切换工作模式", exact: true }).click();
    const menu = page.getByRole("menu", { name: "工作模式" });
    await expect(menu.getByRole("menuitem", { name: "Code", exact: true })).toHaveAttribute("aria-current", "true");
    await menu.getByRole("menuitem", { name: "MiniCode", exact: true }).click();
    await expect(host).toHaveCount(0);

    await page.getByRole("list", { name: "最近聊天", exact: true })
      .getByRole("button", { name: "New chat", exact: true }).click();
    await expect.poll(() => page.evaluate(() => (window as any).__zustandStore.getState().conversationId)).toBe("conv-new-project");
    await expect.poll(() => page.evaluate(() => (window as any).__zustandStore.getState().appMode)).toBe("cowork");
    await page.getByRole("button", { name: "新聊天", exact: true }).click();
    await expect.poll(() => page.evaluate(() => Boolean((window as any).__zustandStore.getState().activeConversationDraftId))).toBe(true);
    const composer = page.locator(".composer-input-region").getByRole("textbox", { name: "消息输入", exact: true });
    await expect.poll(() => page.evaluate(() => (window as any).__zustandStore.getState().currentModel)).toBe("gpt-5");
    await composer.fill("Update the README for private beta.");
    await expect(page.getByRole("button", { name: "发送", exact: true })).toBeEnabled();
    await composer.press("Enter");

    await expect(page.getByRole("region", { name: "助手回复" })).toContainText(
      /Done\. I updated .*README\.md in the selected workspace\./,
      { timeout: 5000 },
    );

    const payloads = await sentPayloads(page);
    expect(payloads).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: "workspace.set", path: workspacePath, permission_mode: "confirm" }),
    ]));

    const userMessage = payloads.find((payload: any) => payload.type === "user_message" && payload.content === "Update the README for private beta.");
    const create = payloads.find((payload: any) => payload.type === "conversation.create");
    expect(create).toMatchObject({ activate: false, workspace_root: workspacePath, conversation_id: expect.any(String) });
    expect(create.conversation_id).not.toBe("conv-new-project");
    expect(userMessage).toMatchObject({
      conversation_id: create.conversation_id,
      workspace_root: workspacePath,
    });
    expect(userMessage).not.toHaveProperty("permission_mode");
    expect(payloads.filter((payload: any) => ["conversation.create", "llm.model.set", "conversation.switch", "user_message"].includes(payload.type))
      .map((payload: any) => payload.type)).toEqual(["conversation.create", "llm.model.set", "conversation.switch", "user_message"]);
    await expect.poll(() => page.evaluate(() => (window as any).__zustandStore.getState().conversationId)).toBe(create.conversation_id);
    expect(await page.evaluate(() => {
      const state = (window as any).__zustandStore.getState();
      return { root: state.conversations.find((item: any) => item.id === "conv-workbench")?.workspaceRoot,
        history: state.conversationMessages["conv-workbench"]?.[0]?.content };
    })).toEqual({ root: "C:/Alpha", history: "Keep Alpha history" });
  });

  test("keeps an opened project visible after its last conversation disappears", async ({ page }, testInfo) => {
    await page.getByRole("button", { name: "新聊天", exact: true }).click();
    await page.evaluate((workspacePath) => {
      (window as any).__mockWs._receive({ type: "workspace.recent.list", projects: [{
        path: workspacePath, name: "MiniCode", project_type: "typescript", last_opened: 1,
      }] });
      const store = (window as any).__zustandStore;
      store.setState({ conversations: [{ id: "last-task", title: "Last project task", workspaceRoot: workspacePath, updatedAt: "2026-09-10" }] });
    }, workspacePath);
    const folder = page.getByRole("region", { name: "工作区 MiniCode" });
    await expect(folder).toBeVisible();
    await expect(folder.getByText("Last project task")).toBeVisible();
    const element = await folder.elementHandle();
    await page.evaluate(() => (window as any).__zustandStore.setState({ conversations: [] }));
    await expect(folder).toBeVisible();
    await expect(folder.getByText("Last project task")).toHaveCount(0);
    await expect(folder.getByRole("button", { name: "在 MiniCode 中开始新聊天" })).toBeVisible();
    expect(await element!.evaluate(node => node.isConnected)).toBe(true);
    await page.screenshot({ path: testInfo.outputPath("empty-project-retained.png") });
  });

  test("Cowork home keeps the composer readable across desktop and mobile", async ({ page }) => {
    await page.setViewportSize({ width: 2048, height: 1100 });
    await page.getByRole("button", { name: "新聊天", exact: true }).click();

    const home = page.locator(".chat-pane-main");
    const composer = page.locator(".composer-container");
    await expect(home).toBeVisible();
    await expect(composer).toBeVisible();

    const [homeBox, composerBox] = await Promise.all([
      home.boundingBox(),
      composer.boundingBox(),
    ]);

    expect(homeBox).not.toBeNull();
    expect(composerBox).not.toBeNull();
    const configuredMaxWidth = await composer.evaluate((element) => {
      const value = getComputedStyle(element).getPropertyValue("--input-max-width");
      return Number.parseFloat(value) || 960;
    });
    expect(composerBox!.width).toBeLessThanOrEqual(configuredMaxWidth);
    expect(Math.abs(
      (composerBox!.x + composerBox!.width / 2) - (homeBox!.x + homeBox!.width / 2),
    )).toBeLessThanOrEqual(2);

    await page.setViewportSize({ width: 390, height: 844 });
    await expect(home).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    const mobileComposerBox = await composer.boundingBox();
    expect(mobileComposerBox).not.toBeNull();
    expect(mobileComposerBox!.width).toBeLessThanOrEqual(390 - 24);
  });

  test("Code without a native workbench keeps chat and drafts across retry and sidebar toggles", async ({ page }, info) => {
    await page.evaluate(workspacePath => {
      const store = (window as any).__zustandStore;
      store.setState({
        appMode: "code",
        workingDirectory: workspacePath,
        messages: [
          {
            id: "user-before-editor",
            role: "user",
            content: "Keep the chat visible after closing code.",
            artifacts: [],
            timestamp: Date.now(),
          },
        ],
        isStreaming: false,
      });
    }, workspacePath);

    const host = page.locator('[data-source-workbench="vscode"]');
    const chat = page.getByRole("complementary", { name: "MiniCode" });
    const input = chat.getByRole("textbox", { name: "消息输入", exact: true });
    await expect(host).toHaveAttribute("data-source-status", "unavailable");
    await expect(chat).toContainText("Keep the chat visible after closing code.");
    await input.fill("Unsent workbench draft");
    await host.getByRole("button", { name: "重试" }).click();
    await expect(host.getByRole("status")).toContainText("完整 VS Code 工作台尚未准备就绪");
    await expect(input).toHaveText("Unsent workbench draft");
    await page.getByRole("button", { name: "关闭右侧栏", exact: true }).click();
    await expect(chat).toBeHidden();
    await expect(host).toBeVisible();
    await page.getByRole("button", { name: "打开右侧栏", exact: true }).click();
    await expect(input).toBeFocused();
    await expect(input).toHaveText("Unsent workbench draft");
    await page.screenshot({ path: info.outputPath("workbench-restored-chat.png") });
    await expect(page.getByText("Keep the chat visible after closing code.")).toBeVisible();
    await expect(page.locator(".composer-input-region").getByRole("textbox", { name: "消息输入", exact: true })).toBeVisible();
  });
});
