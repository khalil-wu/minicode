/** The model and image API are loopback fixtures; desktop, tools, stores, WS and UI are production code. */
import { _electron as electron, expect, test as base, type ElectronApplication, type Page } from "@playwright/test";
import { createServer } from "node:http";
import { createServer as portServer } from "node:net";
import { createRequire } from "node:module";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { isolatedElectronArgs, electronFrontendEnv, frontendFile, pickComposerFiles, pythonExecutable } from "./fixtures/electron";

type Fact = Record<string, any>;
const root = path.resolve(import.meta.dirname, "../../..");
const evidence = path.resolve(process.env.MINICODE_IMAGE_E2E_EVIDENCE_ROOT || path.join(root, "output/playwright/imagegen-boundary"));
const fixtureModel = "image-boundary-loopback";
const text = (message: Fact) => typeof message.content === "string" ? message.content
  : (message.content || []).map((part: Fact) => part.text || "").join("\n");

class ImageProvider {
  png = "";
  baseUrl = "";
  readonly requests: Fact[] = [];
  readonly imageRequests: Fact[] = [];
  readonly routes = new Map<string, string>();
  readonly counts = new Map<string, number>();
  readonly issued = new Map<string, number>();
  releaseImage: (() => void) | undefined;
  readonly server = createServer(async (request, response) => {
    if (request.method === "GET") {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ data: [{ id: fixtureModel, object: "model" }] })); return;
    }
    const chunks: Buffer[] = []; for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (request.url?.startsWith("/v1/images/generations")) {
      this.imageRequests.push({ at: Date.now(), path: request.url, authorization: request.headers.authorization || "", actor: request.headers["x-openai-actor-authorization"], turn: request.headers["x-codex-image-turn-id"], body });
      if (["IMAGE_E2E_SUCCESS", "IMAGE_E2E_MULTIPLE_SECOND"].includes(body.prompt)) await new Promise<void>(resolve => { this.releaseImage = resolve; });
      response.writeHead(body.prompt === "IMAGE_E2E_FAILURE" ? 401 : body.prompt === "IMAGE_E2E_UNSUPPORTED" ? 404 : 200, { "content-type": "application/json" });
      response.end(JSON.stringify(body.prompt === "IMAGE_E2E_UNSUPPORTED"
        ? { error: { message: "This text endpoint does not support image generation", code: "unsupported_image_api" } }
        : body.prompt === "IMAGE_E2E_FAILURE"
        ? { error: { message: "IMAGE_API_EXPECTED_FAILURE", type: "fixture_rejection" } }
        : { data: [{ b64_json: body.prompt === "IMAGE_E2E_MALFORMED" ? Buffer.from("not an image").toString("base64") : this.png }] })); return;
    }
    // Responses requests can omit the user message when continuing a response.
    const input: Fact[] = typeof body.input === "string" ? [{ role: "user", content: body.input }] : body.input;
    const source = input.filter((message: Fact) => message.role === "user").map(text)
      .findLast((value: string) => /IMAGE_E2E_(SUCCESS|FAILURE|UNSUPPORTED|MALFORMED|UNSELECTED|MULTIPLE|MIXED_(?:SUCCESS|FAILURE)_FIRST)/.test(value)) || "";
    const route = source.match(/IMAGE_E2E_(SUCCESS|FAILURE|UNSUPPORTED|MALFORMED|UNSELECTED|MULTIPLE|MIXED_(?:SUCCESS|FAILURE)_FIRST)/)?.[0] || this.routes.get(body.previous_response_id) || "auxiliary";
    const index = this.counts.get(route) || 0; this.counts.set(route, index + 1);
    const tools = (body.tools || []).map((tool: Fact) => tool.name);
    const trace = { at: Date.now(), route, index, tools, selectedTool: "" }; this.requests.push(trace);
    let content = route === "auxiliary" ? "Image boundary audit" : `${route}_DONE`;
    let selection: Fact | undefined;
    const call = (name: string, args: Fact) => {
      const tool = body.tools.find((candidate: Fact) => candidate.name === name);
      if (!tool) throw new Error(`Missing Responses tool ${name}: ${tools.join(", ")}`);
      const call_id = `image-${route}-${index}`;
      selection = tool.type === "custom"
        ? { type: "custom_tool_call", id: "ctc_" + call_id, name, call_id, input: args.code, status: "completed" }
        : { type: "function_call", id: "fc_" + call_id, name, call_id, arguments: JSON.stringify(args), status: "completed" };
    };
    // A native host replaces the provisional cell_<uuid> before returning the
    // receipt. Treat the returned token as opaque, including dashes and numbers.
    const output = input.filter(item => ["function_call_output", "custom_tool_call_output"].includes(item.type));
    const result = output.findLast(item => /^Script (?:running|completed|failed|terminated)\b/m.test(text({ content: item.output }))) ?? output.at(-1);
    const status = text({ content: result?.output }).split("\n", 1)[0].trim();
    const runningCell = status.match(/^Script running with cell ID\s+(\S+)$/)?.[1];
    Object.assign(trace, { previous: body.previous_response_id, inputKinds: input.map(item => item.role || item.type),
      callId: result?.call_id, status: status.startsWith("Script ") ? status.slice(0, 128) : undefined, runningCell });
    if (route !== "auxiliary" && tools.length) {
      if (runningCell) call("wait", { cell_id: runningCell, yield_time_ms: 10000, max_tokens: 1000 });
      else if ((this.issued.get(route) || 0) === 0 || ((route === "IMAGE_E2E_MULTIPLE" || route.startsWith("IMAGE_E2E_MIXED")) && this.issued.get(route) === 1)) {
        const issued = this.issued.get(route) || 0;
        const prompt = route.startsWith("IMAGE_E2E_MIXED")
          ? ((route === "IMAGE_E2E_MIXED_FAILURE_FIRST") === (issued === 0) ? "IMAGE_E2E_FAILURE" : "IMAGE_E2E_MIXED_VALID")
          : route === "IMAGE_E2E_MULTIPLE" ? (issued === 0 ? "IMAGE_E2E_MULTIPLE_FIRST" : "IMAGE_E2E_MULTIPLE_SECOND") : route;
        const publish = route === "IMAGE_E2E_UNSELECTED" ? 'text("generated for inspection only")' : "generatedImage(result)";
        const code = `// @exec: {"yield_time_ms": 1000}\nconst result = await tools.image_gen__imagegen(${JSON.stringify({ prompt })}); if (result.is_error) text(result.content); else ${publish};`;
        this.issued.set(route, issued + 1);
        call("exec", { code });
      }
    }
    trace.selectedTool = selection?.name || "";
    const item = selection || { type: "message", id: `msg_${route}_${index}`, role: "assistant", status: "completed",
      content: [{ type: "output_text", text: content, annotations: [] }] };
    const id = `resp_${route}_${index}`;
    this.routes.set(id, route);
    const event = (type: string, data: Fact) => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;
    response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
    response.write(event("response.created", { response: { id, status: "in_progress", output: [] } }));
    response.write(event("response.output_item.done", { output_index: 0, item }));
    response.end(event("response.completed", { response: { id, status: "completed", output: [item],
      usage: { input_tokens: 100, output_tokens: 30, total_tokens: 130 } } }));
  });
  async start() { await new Promise<void>((resolve, reject) => this.server.once("error", reject).listen(0, "127.0.0.1", resolve)); this.baseUrl = `http://127.0.0.1:${(this.server.address() as { port: number }).port}`; return this.baseUrl + "/v1"; }
  async close() { this.releaseImage?.(); await new Promise<void>(resolve => { this.server.close(() => resolve()); this.server.closeAllConnections(); }); }
}

async function freePort() { const server = portServer(); await new Promise<void>((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve)); const port = (server.address() as { port: number }).port; await new Promise<void>(resolve => server.close(() => resolve())); return port; }
async function ready(page: Page) { await expect.poll(() => page.evaluate(() => Boolean((window as any).__zustandStore?.getState().isConnected)), { timeout: 60_000 }).toBe(true); }

// The last macOS main window hides on native close; only app quit destroys it.
async function closeNativeImageWindow(app: ElectronApplication, page: Page) {
  const stages: Fact[] = [];
  const record = async (stage: string, details: Fact = {}) => {
    stages.push({ stage, at: new Date().toISOString(), ...details });
    await writeFile(path.join(evidence, "native-close-stages.local.json"), JSON.stringify(stages, null, 2));
  };
  await record("native-window-target-requested");
  const nativeWindow = await test.step("IMAGE teardown: obtain the actual BrowserWindow", () => app.browserWindow(page));
  await record("native-window-target-received");
  await record("native-close-evaluation-requested");
  const windowId = await nativeWindow.evaluate(window => window.id);
  // Schedule closing only after the native handle is released. A window-owned
  // evaluate cannot reliably return a value once the last renderer is gone.
  await nativeWindow.dispose();
  const receiptFile = await app.evaluate(({ app, BrowserWindow }, id) => {
    const target = BrowserWindow.fromId(id);
    if (!target) throw new Error("Missing image test window");
    const receipt = process.getBuiltinModule("node:path")!.join(app.getPath("userData"), "native-image-close.json");
    const fs = process.getBuiltinModule("node:fs")!;
    target.once("closed", () => fs.writeFileSync(receipt, JSON.stringify({ windowId: id, closedEvent: true, mainProcessAt: Date.now() })));
    return receipt;
  }, windowId);
  await record("native-close-observer-attached", { windowId });
  if (process.platform === "darwin") {
    const native = await app.evaluate(({ BrowserWindow }, id) => {
      const target = BrowserWindow.fromId(id);
      if (!target) throw new Error("Missing image test window");
      let closeRequested = false;
      target.once("close", () => { closeRequested = true; });
      target.close();
      return { closeRequested, hidden: !target.isDestroyed() && !target.isVisible() };
    }, windowId);
    expect(native).toEqual({ closeRequested: true, hidden: true });
    await record("native-window-hidden-on-close", native);
  }
  await record("playwright-app-close-requested");
  await test.step("IMAGE teardown: actual window closed event and Playwright exit", async () => {
    await Promise.all([
      page.waitForEvent("close", { timeout: 20_000 }),
      app.close(),
    ]);
    const receipt = JSON.parse(await readFile(receiptFile, "utf8"));
    expect(receipt).toMatchObject({ windowId, closedEvent: true, mainProcessAt: expect.any(Number) });
    await record("native-closed-evaluation-returned", { receipt });
  });
  await record("playwright-app-close-returned");
}

async function closeImageProvider(provider: ImageProvider) {
  const stages: Fact[] = [{ stage: "provider-close-requested", at: new Date().toISOString() }];
  const target = path.join(evidence, "provider-close-stages.local.json");
  try {
    await writeFile(target, JSON.stringify(stages, null, 2));
  } finally {
    await provider.close();
  }
  stages.push({ stage: "provider-close-returned", at: new Date().toISOString() });
  await writeFile(target, JSON.stringify(stages, null, 2));
}

type ImageDesktop = {
  app: ElectronApplication; page: Page; profile: string; workspace: string; attachment: string;
  provider: ImageProvider; providerUrl: string; wire: Fact[]; errors: string[]; desktopLogs: string[]; timings: Fact[];
};

// Fixture teardown also runs when Playwright times out or an evidence write fails.
const test = base.extend<{ imageDesktop: ImageDesktop }>({
  imageDesktop: async ({}, use) => {
    const temp = await realpath(tmpdir());
    if (process.platform === "darwin") {
      const isolation = process.env.MINICODE_E2E_ISOLATION_ROOT;
      if (!isolation || !temp.startsWith("/Volumes/D/") || !temp.startsWith(await realpath(isolation) + path.sep)) {
        throw new Error("Set MINICODE_E2E_ISOLATION_ROOT and TMPDIR to the isolated D drive test run");
      }
    }
    await mkdir(evidence, { recursive: true });
    const provider = new ImageProvider();
    let app: ElectronApplication | undefined;
    let child: ReturnType<ElectronApplication["process"]> | undefined;
    let page: Page | undefined;
    const profile = await mkdtemp(path.join(temp, "mc-img-"));
    try {
      const workspace = path.join(profile, "workspace"), config = profile;
      for (const directory of ["data", ".minicode", "workspace", "codex", "claude"]) await mkdir(path.join(profile, directory));
      const providerUrl = await provider.start();
      const headers = { "x-openai-actor-authorization": "loopback-image-actor" };
      await writeFile(path.join(profile, "settings.json"), JSON.stringify({
        agent: { code_mode_only: true }, memory: { enabled: false }, features: { memories: false, image_generation: true },
        llm: { provider: "custom", custom: { base_url: providerUrl, model: fixtureModel, wire_api: "responses", headers,
          model_metadata: { [fixtureModel]: { input_modalities: ["text", "image"], supports_custom_tools: true } } } },
      }));
      await writeFile(path.join(profile, ".minicode/models.json"), JSON.stringify({ providers: { custom: {
        api: "openai-responses", base_url: providerUrl, api_key: "loopback-model-key", headers,
        models: [{ id: fixtureModel, name: fixtureModel, input: ["text", "image"], context_window: 128000, max_tokens: 4096 }],
      } } }));
      await writeFile(path.join(profile, "data/trusted_workspaces.json"), JSON.stringify({ version: 1, roots: [workspace] }));
      await writeFile(path.join(profile, "desktop-preferences.json"), JSON.stringify({ localeOverride: "zh-CN", confirmBeforeClose: "never", turnCompletionNotifications: "never", questionNotifications: false, permissionNotifications: false, defaultPermissionMode: "bypass" }));
      const attachment = path.join(workspace, "keep-draft.txt"); await writeFile(attachment, "Preserve this actual attachment.\n");
      const entry = path.join(import.meta.dirname, "fixtures/offscreen-desktop.cjs");
      const { ELECTRON_RUN_AS_NODE: _node, ...environment } = process.env;
      const launchEnv = { ...environment, CODEX_HOME: path.join(profile, "codex"), CLAUDE_CONFIG_DIR: path.join(profile, "claude") };
      app = await electron.launch({ executablePath: createRequire(path.join(root, "desktop/package.json"))("electron"), args: isolatedElectronArgs(entry, profile), cwd: path.join(root, "desktop"), env: {
        ...launchEnv, MINICODE_USER_DATA_DIR: profile, MINICODE_STATE_ROOT: profile, MINICODE_CONFIG_DIR: config,
        ...electronFrontendEnv("", undefined, launchEnv), MINICODE_PYTHON: pythonExecutable(), MINICODE_BACKEND_PORT: String(await freePort()), MINICODE_DISABLE_HARDWARE_ACCELERATION: "1",
        MINICODE_SYSTEM_CONFIG_FILE: path.join(profile, "no-system.toml"), MINICODE_REQUIREMENTS_FILE: path.join(profile, "no-requirements.toml"), MINICODE_MANAGED_SETTINGS_DIR: path.join(profile, "managed"),
        LLM_PROVIDER: "custom", CUSTOM_API_KEY: "loopback-model-key", CUSTOM_BASE_URL: providerUrl, CUSTOM_MODEL: fixtureModel, CUSTOM_WIRE_API: "responses", CUSTOM_REASONING_EFFORT: "", CUSTOM_SMALL_FAST_MODEL: "",
        OPENAI_API_KEY: "", ANTHROPIC_API_KEY: "", OPENAI_BASE_URL: "", OPENAI_MODEL: "", ANTHROPIC_BASE_URL: "", ANTHROPIC_MODEL: "", PYTHONUTF8: "1", PYTHONIOENCODING: "utf-8",
      } });
      const wire: Fact[] = [], errors: string[] = [], desktopLogs: string[] = [], timings: Fact[] = [];
      // Playwright disposes the Electron dispatcher during app.close(). Cache the
      // OS process now so an error recovery never looks up a disposed handle.
      child = app.process();
      child.stdout?.on("data", chunk => desktopLogs.push(String(chunk)));
      child.stderr?.on("data", chunk => desktopLogs.push(String(chunk)));
      const isolation = await app.evaluate(({ app }) => ({
        profile: app.getPath("userData"), session: app.getPath("sessionData"),
        credentials: process.env.MINICODE_CREDENTIALS_STORE, mock: app.commandLine.hasSwitch("use-mock-keychain"),
      }));
      expect(isolation.profile).toBe(profile);
      if (environment.MINICODE_E2E_ISOLATION_ROOT) expect(isolation.session).toBe(path.join(profile, "session-data"));
      if (process.platform === "darwin") expect(isolation).toMatchObject({ credentials: "ephemeral", mock: true });
      page = await app.firstWindow(); page.on("pageerror", error => errors.push(error.message));
      page.on("dialog", () => {});
      page.on("console", message => { if (["error", "warning"].includes(message.type())) desktopLogs.push(`[renderer ${message.type()}] ${message.text()}\n`); });
      const cdp = await page.context().newCDPSession(page); await cdp.send("Network.enable");
      cdp.on("Network.webSocketFrameReceived", ({ response }) => { if (response.opcode === 1) wire.push({ at: Date.now(), ...JSON.parse(response.payloadData) }); });
      await use({ app, page, profile, workspace, attachment, provider, providerUrl, wire, errors, desktopLogs, timings });
    } finally {
      const cleanup = await Promise.allSettled([
        closeImageProvider(provider),
        app && page && !page.isClosed() ? closeNativeImageWindow(app, page) : app?.close(),
      ]);
      const failures = cleanup.flatMap(result => result.status === "rejected" ? [result.reason] : []);
      if (cleanup[1].status === "rejected" && app && child?.exitCode === null && child.signalCode === null) {
        await app.close().catch(error => failures.push(error));
      }
      await rm(profile, { recursive: true, force: true, maxRetries: 3 }).catch(error => failures.push(error));
      if (failures.length) {
        const details = failures.map(error => error instanceof Error
          ? { name: error.name, message: error.message, stack: error.stack }
          : { message: String(error) });
        await writeFile(path.join(evidence, "cleanup-failure.json"), JSON.stringify(details, null, 2));
        throw new AggregateError(failures, `Isolated desktop cleanup failed: ${details.map(detail => detail.message).join(" / ")}`);
      }
    }
  },
});

test.setTimeout(240_000);
test("image API ownership, progress, hidden drafts, persisted projection and real errors", async ({ imageDesktop }) => {
  const { app, page, profile, workspace, attachment, provider, wire, errors, desktopLogs, timings } = imageDesktop;
  const capture = async (name: string) => { await page.screenshot({ path: path.join(evidence, name + ".png"), animations: "disabled" }); await writeFile(path.join(evidence, name + ".txt"), await page.locator("body").innerText()); };
  const createConversation = async () => {
    const previous = await page.evaluate(() => (window as any).__zustandStore.getState().conversationId);
    await page.evaluate(workspace => (window as any).__zustandStore.getState().createConversation({ bindWorkspace: true, workspaceRoot: workspace, appMode: "cowork" }), workspace);
    await expect.poll(() => page.evaluate(() => (window as any).__zustandStore.getState().conversationId)).not.toBe(previous);
    await page.evaluate(() => (window as any).__zustandStore.getState().setPermissionMode("bypass"));
    return await page.evaluate(() => (window as any).__zustandStore.getState().conversationId as string);
  };
  const select = async (id: string) => { await page.evaluate(id => (window as any).__zustandStore.getState().requestConversationSwitch(id), id); await expect.poll(() => page.evaluate(() => (window as any).__zustandStore.getState().pendingConversationSwitchId)).toBeNull(); expect(await page.evaluate(() => (window as any).__zustandStore.getState().conversationId)).toBe(id); };
  const send = async (route: string) => { const input = page.locator('.composer-input-region [role="textbox"]').first(); await input.fill(`${route}: Generate the image using the imagegen skill with the configured image provider.`); const start = Date.now(); await input.press("Enter"); await expect(input).toHaveText(""); timings.push({ name: route + "-composer-ack", elapsedMs: Date.now() - start }); };
  const showOriginalImageError = async (owner: string, name: string) => {
    await expect(page.locator(".assistant-cell-image-placeholder")).toHaveCount(0);
    const call = wire.find(event => event.type === "tool_call" && event.conversation_id === owner && event.name === "generate_image"
      && wire.some(result => result.type === "tool_result" && result.id === event.id && result.status === "failed"));
    expect(call).toBeTruthy();
    const original = wire.find(event => event.type === "tool_result" && event.conversation_id === owner && event.id === call!.id)!;
    const detail = original.summary.replace(/^Image generation failed:\s*/, "");
    await capture(name + "-folded");
    if (await page.locator('.chat-turn-process[data-collapsed="true"]').count()) await page.getByRole("button", { name: "展开处理步骤", exact: true }).click();
    const row = page.locator('.chat-turn-process .activity-cell[data-status="failed"]').filter({ hasText: "Generate image" });
    await expect(row).toHaveCount(1); await row.getByRole("button", { name: "展开活动详情", exact: true }).click();
    await expect(row).toContainText(detail); await expect(page.locator(".assistant-cell-image-error")).toHaveCount(0);
    await capture(name + "-original-call-details");
  };
  let originalFailure: unknown;
  try {
    await ready(page); expect(page.url()).toBe(pathToFileURL(frontendFile()).href);
    provider.png = await page.evaluate(() => { const canvas = document.createElement("canvas"); canvas.width = 480; canvas.height = 300; const ctx = canvas.getContext("2d")!; ctx.fillStyle = "#6d5efc"; ctx.fillRect(0, 0, 480, 300); ctx.fillStyle = "#2cccb9"; ctx.fillRect(150, 75, 180, 150); return canvas.toDataURL("image/png").split(",")[1]; });
    await capture("00-current-build-home");
    await page.evaluate(() => { const store = (window as any).__zustandStore.getState(); store.setSettingsTab("connectors"); store.toggleSettings(); });
    await expect(page.locator('[data-settings-tab="connectors"]')).toBeVisible(); await capture("00-current-build-connectors");
    await page.evaluate(() => (window as any).__zustandStore.getState().toggleSettings());
    const first = await createConversation(); await send("IMAGE_E2E_SUCCESS");
    await expect.poll(() => provider.imageRequests.length, { timeout: 45_000 }).toBe(1);
    await expect(page.getByRole("button", { name: "停止", exact: true })).toBeVisible();
    await expect(page.locator(".assistant-cell-image-placeholder").first()).toBeVisible(); await capture("01-running-image");
    const composer = page.locator('.composer-input-region [role="textbox"]').first(); await composer.fill("UNSENT_IMAGE_OWNER_DRAFT");
    await pickComposerFiles(app, page, [attachment], path.join(evidence, "native-attachment-picker.json"));
    await expect.poll(() => page.evaluate(() => (window as any).__zustandStore.getState().attachments[0]?.status)).toBe("ready");
    const second = await createConversation(); await page.locator('.composer-input-region [role="textbox"]').first().fill("UNSENT_OTHER_DRAFT");
    await expect.poll(() => provider.requests.some(request => request.route === "IMAGE_E2E_SUCCESS" && request.selectedTool === "wait"), { timeout: 30_000 }).toBe(true);
    provider.releaseImage!();
    await expect.poll(() => wire.some(event => event.type === "done" && event.conversation_id === first), { timeout: 45_000 }).toBe(true);
    await expect(page.locator(".assistant-cell-image-card")).toHaveCount(0); await capture("02-other-conversation-draft");
    const switchAt = Date.now(); await select(first);
    const image = page.locator(".assistant-cell-generated-image"); await expect(image).toHaveCount(1);
    await expect.poll(() => image.evaluate((node: HTMLImageElement) => node.complete && node.naturalWidth > 0)).toBe(true);
    timings.push({ name: "select-to-loaded-image", elapsedMs: Date.now() - switchAt });
    await expect(page.locator('.composer-input-region [role="textbox"]').first()).toHaveText("UNSENT_IMAGE_OWNER_DRAFT");
    expect(await page.evaluate(() => (window as any).__zustandStore.getState().attachments[0]?.name)).toBe("keep-draft.txt");
    await capture("03-generated-image-owner-draft");
    const openAt = Date.now(); await page.getByRole("button", { name: "已生成图像 1", exact: true }).click(); await expect(page.getByRole("dialog", { name: "图片预览", exact: true })).toBeVisible();
    timings.push({ name: "open-image-lightbox", elapsedMs: Date.now() - openAt }); await capture("04-generated-image-lightbox"); await page.getByRole("button", { name: "关闭图像预览", exact: true }).click();
    const generated = wire.find(event => event.type === "artifact.preview" && event.conversation_id === first);
    expect(generated).toMatchObject({ source: "image_generation", operation: "generate_image", tool_call_id: expect.any(String) });
    const filename = generated!.tool_call_id.replace(/[^a-zA-Z0-9_-]/g, "_") + ".png";
    expect(await readFile(path.join(workspace, "generated_images", filename))).toEqual(Buffer.from(provider.png, "base64"));
    expect(provider.imageRequests[0]).toMatchObject({ authorization: "Bearer loopback-model-key", actor: "loopback-image-actor",
      turn: expect.stringMatching(/.+/), path: "/v1/images/generations", body: { prompt: "IMAGE_E2E_SUCCESS", model: "gpt-image-2" } });
    await page.reload(); await ready(page); await select(first);
    await expect(page.locator(".assistant-cell-generated-image")).toHaveCount(1);
    await expect.poll(() => page.locator(".assistant-cell-generated-image").evaluate((node: HTMLImageElement) => node.complete && node.naturalWidth > 0)).toBe(true);
    await capture("05-reconnected-single-image"); await select(second); await expect(page.locator('.composer-input-region [role="textbox"]').first()).toHaveText("UNSENT_OTHER_DRAFT");
    await createConversation(); await send("IMAGE_E2E_UNSELECTED");
    await expect(page.getByText("IMAGE_E2E_UNSELECTED_DONE", { exact: true })).toBeVisible({ timeout: 45_000 });
    await expect(page.locator(".assistant-cell-image-card")).toHaveCount(0);
    await expect(page.locator(".assistant-cell-image-placeholder")).toHaveCount(0);
    await capture("06-unselected-image-completed");
    await createConversation(); await send("IMAGE_E2E_MULTIPLE");
    await expect.poll(() => provider.imageRequests.some(request => request.body.prompt === "IMAGE_E2E_MULTIPLE_SECOND"), { timeout: 45_000 }).toBe(true);
    await expect(page.locator(".assistant-cell-generated-image")).toHaveCount(1);
    await expect(page.locator('.assistant-cell-image-placeholder[data-status="running"]')).toHaveCount(1);
    expect(await page.locator(".assistant-cell-generated").evaluate(node => {
      const image = node.querySelector(".assistant-cell-image-card")!;
      const pending = node.querySelector(".assistant-cell-image-placeholder")!;
      return Boolean(image.compareDocumentPosition(pending) & Node.DOCUMENT_POSITION_FOLLOWING);
    })).toBe(true);
    await capture("07-one-image-and-next-running");
    provider.releaseImage!();
    await expect(page.getByText("IMAGE_E2E_MULTIPLE_DONE", { exact: true })).toBeVisible({ timeout: 45_000 });
    await expect(page.locator(".assistant-cell-generated-image")).toHaveCount(2);
    await expect(page.getByRole("button", { name: "已生成图像 1", exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: "已生成图像 2", exact: true })).toBeVisible();
    await expect(page.locator(".assistant-cell-image-placeholder")).toHaveCount(0); await capture("08-two-selected-images");
    for (const route of ["IMAGE_E2E_MIXED_SUCCESS_FIRST", "IMAGE_E2E_MIXED_FAILURE_FIRST"]) {
      const conversation = await createConversation(); await send(route);
      await expect(page.getByText(`${route}_DONE`, { exact: true })).toBeVisible({ timeout: 45_000 });
      await expect(page.locator(".assistant-cell-generated-image")).toHaveCount(1);
      await expect(page.locator('.assistant-cell-image-placeholder[data-status="failed"]')).toHaveCount(0);
      await expect(page.locator('.assistant-cell-image-placeholder[data-running="true"]')).toHaveCount(0);
      await expect.poll(() => page.evaluate(() => !(window as any).__zustandStore.getState().isStreaming)).toBe(true);
      await showOriginalImageError(conversation, route === "IMAGE_E2E_MIXED_SUCCESS_FIRST" ? "09-success-then-failure" : "10-failure-then-success");
      const artifact = wire.find(event => event.type === "artifact.preview" && event.conversation_id === conversation)!;
      expect(wire.some(event => event.type === "agent.progress" && event.conversation_id === conversation && event.status === "completed" && event.tool_call_id === artifact.tool_call_id)).toBe(true);
    }
    for (const route of ["IMAGE_E2E_FAILURE", "IMAGE_E2E_UNSUPPORTED", "IMAGE_E2E_MALFORMED"]) {
      const owner = await createConversation(); await send(route); await expect(page.getByText(`${route}_DONE`, { exact: true })).toBeVisible({ timeout: 45_000 });
      await expect.poll(() => page.evaluate(() => !(window as any).__zustandStore.getState().isStreaming)).toBe(true);
      await expect(page.getByRole("button", { name: "停止", exact: true })).toHaveCount(0);
      await expect(page.locator('[data-session-row][data-active="true"] .session-status-spinner')).toHaveCount(0);
      await expect(page.locator(".assistant-cell-image-card")).toHaveCount(0);
      await expect(page.locator(".assistant-cell-image-placeholder[data-status=failed]")).toHaveCount(0);
      await showOriginalImageError(owner, route === "IMAGE_E2E_FAILURE" ? "11-provider-failure" : route === "IMAGE_E2E_UNSUPPORTED" ? "12-api-unsupported" : "13-malformed-image");
      expect(await page.locator("body").innerText()).not.toContain("请检查图像模型与 Provider 配置");
    }
    expect(errors).toEqual([]);
  } catch (error) {
    originalFailure = error;
    throw error;
  } finally {
    await writeFile(path.join(evidence, "wire.json"), JSON.stringify(wire, null, 2));
    await writeFile(path.join(evidence, "result.json"), JSON.stringify({ profile, workspace, providerRequests: provider.requests, imageRequests: provider.imageRequests, errors, timings, failure: originalFailure instanceof Error ? originalFailure.message : originalFailure }, null, 2));
    await writeFile(path.join(evidence, "desktop.log"), desktopLogs.join(""));
    await writeFile(path.join(evidence, "connection.json"), JSON.stringify(await page.evaluate(() => {
      const runtime = (window as any).__MINICODE_RUNTIME__ || {}, state = (window as any).__zustandStore?.getState();
      return { url: window.location.href, connected: state?.isConnected, runtimeKeys: Object.keys(runtime),
        runtimeLocation: Object.fromEntries(Object.entries(runtime).filter(([key, value]) => /url|port|ready|revision|status/i.test(key) && !/token|auth|key/i.test(key) && ["string", "number", "boolean"].includes(typeof value))) };
    }).catch(error => ({ connectionReadError: error instanceof Error ? { name: error.name, message: error.message } : String(error) })), null, 2));
  }
});
