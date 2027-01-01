/** Provider HTTP replies are controlled; Desktop/IPC/WS/config/ModelRuntime/repository are production code. */
import { _electron, expect, test, type ElectronApplication, type Page } from "@playwright/test";
import { createRequire } from "node:module";
import { createServer } from "node:http";
import { createServer as portServer } from "node:net";
import { cp, lstat, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { isolatedElectronArgs, electronFrontendEnv, pythonExecutable, frontendFile } from "./fixtures/electron";

type Fact = Record<string, any>;
const root = path.resolve(import.meta.dirname, "../../..");
const evidenceRoot = path.resolve(process.env.MINICODE_MODEL_PERMISSION_E2E_EVIDENCE_ROOT || path.join(root, "output/playwright/model-permission"));
const modelA = "audit-model-a", modelB = "audit-model-b";
const providerConfig = (): Fact => ({ llm: { provider: "custom", custom: {
  model: modelA, reasoning_effort: "medium", available_models: [modelA, modelB],
  model_metadata: {
    [modelA]: { reasoning_effort_levels: ["low", "medium", "high"], default_reasoning_effort: "medium", context_window: 65536, max_output_tokens: 4096 },
    [modelB]: { reasoning_effort_levels: ["low", "high"], default_reasoning_effort: "low", context_window: 65536, max_output_tokens: 4096 },
  },
} } });
const marker = /MODEL_PERMISSION_QA:([a-z0-9_-]+)/i;
const messageText = (message: Fact): string => typeof message.content === "string" ? message.content : message.content.map((part: Fact) => part.text || "").join("\n");

class ControlledProvider {
  readonly requests: Fact[] = [];
  readonly responses: Fact[] = [];
  phase = "warm";
  constructor(readonly models: string[]) {}
  readonly server = createServer(async (request, response) => {
    if (request.method === "GET") {
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify({ data: this.models.map(id => ({ id, object: "model" })) }));
      return;
    }
    const chunks: Buffer[] = []; for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const rawBody = Buffer.concat(chunks).toString("utf8"), body = JSON.parse(rawBody);
    const lastProbe = body.messages.filter((message: Fact) => message.role === "user").map(messageText).findLast((text: string) => marker.test(text));
    const caseKey = lastProbe?.match(marker)[1] || "auxiliary";
    const main = Boolean(body.tools?.length), content = main && caseKey !== "auxiliary" ? `MODEL_PERMISSION_COMPLETE:${caseKey}` : "Model controls audit";
    const index = this.requests.length, id = `model-control-${index}`;
    this.requests.push({ phase: this.phase, index, at: new Date().toISOString(), url: request.url, caseKey, main, rawBody, body });
    const frames = [
      { id, object: "chat.completion.chunk", choices: [{ index: 0, delta: { content }, finish_reason: null }] },
      { id, object: "chat.completion.chunk", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
    ];
    const bytes = frames.map(frame => `data: ${JSON.stringify(frame)}\n\n`).join("") + "data: [DONE]\n\n";
    this.responses.push({ phase: this.phase, index, caseKey, main, frames, bytes });
    response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" }); response.end(bytes);
  });
  async start() {
    await new Promise<void>(resolve => this.server.listen(0, "127.0.0.1", resolve));
    return `http://127.0.0.1:${(this.server.address() as { port: number }).port}/v1`;
  }
  async close() { await new Promise<void>((resolve, reject) => this.server.close(error => error ? reject(error) : resolve())); }
}

async function freePort() {
  const server = portServer(); await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const value = (server.address() as { port: number }).port; await new Promise<void>(resolve => server.close(() => resolve())); return value;
}

class DesktopRun {
  app!: ElectronApplication;
  page!: Page;
  phase = "warm";
  readonly wire: Fact[] = [];
  readonly desktopOutput: Fact[] = [];
  readonly pageErrors: Fact[] = [];
  readonly rendererWarnings: Fact[] = [];
  readonly checks: Fact[] = [];
  readonly native: Fact[] = [];
  readonly records: Fact[] = [];
  readonly screenshots: string[] = [];
  readonly localIpc: Fact[] = [];
  currentScenario = "launch";
  passed = false;
  closed = true;
  constructor(readonly profile: string, readonly workspace: string, readonly evidence: string, readonly provider: ControlledProvider) {}
  async launch() {
    const { ELECTRON_RUN_AS_NODE: _node, ...environment } = process.env;
    const isolatedMac = process.platform === "darwin" && Boolean(environment.MINICODE_E2E_ISOLATION_ROOT);
    this.provider.phase = this.phase;
    this.app = await _electron.launch({ executablePath: createRequire(path.join(root, "desktop/package.json"))("electron"),
      args: isolatedElectronArgs(path.join(import.meta.dirname, "fixtures/offscreen-desktop.cjs"), this.profile), cwd: path.join(root, "desktop"),
      env: { ...environment, ...(isolatedMac ? { MAC_CHROMIUM_TMPDIR: tmpdir() } : {}),
        MINICODE_USER_DATA_DIR: this.profile, MINICODE_BACKEND_PORT: String(await freePort()), ...electronFrontendEnv(),
        MINICODE_PYTHON: pythonExecutable(),
        MINICODE_DISABLE_HARDWARE_ACCELERATION: "1", MINICODE_SYSTEM_CONFIG_FILE: path.join(this.profile, "absent-system.toml"),
        MINICODE_REQUIREMENTS_FILE: path.join(this.profile, "absent-requirements.toml"), MINICODE_MANAGED_SETTINGS_DIR: path.join(this.profile, "managed"),
        LLM_PROVIDER: "custom", CUSTOM_API_KEY: "fixture-model-control", CUSTOM_BASE_URL: "", CUSTOM_MODEL: "", CUSTOM_WIRE_API: "chat", CUSTOM_REASONING_EFFORT: "", CUSTOM_SMALL_FAST_MODEL: "",
        OPENAI_API_KEY: "", OPENAI_BASE_URL: "", OPENAI_MODEL: "", ANTHROPIC_API_KEY: "", ANTHROPIC_BASE_URL: "", ANTHROPIC_MODEL: "" } });
    this.closed = false;
    const phase = this.phase;
    this.app.process().stdout?.on("data", bytes => this.desktopOutput.push({ phase, stream: "stdout", text: String(bytes) }));
    this.app.process().stderr?.on("data", bytes => this.desktopOutput.push({ phase, stream: "stderr", text: String(bytes) }));
    this.page = await this.app.firstWindow();
    this.page.on("pageerror", error => this.pageErrors.push({ phase, message: error.message }));
    this.page.on("console", event => { if (["warning", "error"].includes(event.type())) this.rendererWarnings.push({ phase, type: event.type(), text: event.text() }); });
    const cdp = await this.page.context().newCDPSession(this.page); await cdp.send("Network.enable");
    cdp.on("Network.webSocketFrameReceived", ({ response }) => { if (response.opcode === 1) this.wire.push({ phase, at: new Date().toISOString(), ...JSON.parse(response.payloadData) }); });
    cdp.on("Network.webSocketFrameSent", ({ response }) => { if (response.opcode === 1) this.wire.push({ phase, at: new Date().toISOString(), outbound: true, ...JSON.parse(response.payloadData) }); });
    await this.page.waitForLoadState("load");
    await expect.poll(() => this.page.evaluate(() => Boolean((window as any).__zustandStore?.getState().isConnected)), { timeout: 60_000 }).toBe(true);
    expect(this.page.url()).toBe(pathToFileURL(frontendFile()).href);
    if (isolatedMac) await this.checkLocalIpc();
    await this.checkHidden();
  }
  async checkLocalIpc() {
    const services = ["codex-app-pipe", "artifact-session-host"];
    const singleton = await realpath(path.join(this.profile, "SingletonSocket"));
    expect(singleton.startsWith(tmpdir() + path.sep)).toBe(true);
    expect(Buffer.byteLength(singleton)).toBeLessThan(104);
    expect((await lstat(singleton)).isSocket()).toBe(true);
    await expect.poll(async () => {
      const log = await readFile(path.join(this.profile, "desktop.log"), "utf8").catch(error => {
        if (error.code === "ENOENT") return "";
        throw error;
      });
      const sockets = await Promise.all(services.map(async service => {
        const line = log.split("\n").findLast(entry => entry.includes(`[${service}] listening on `));
        if (!line) return null;
        const socket = line.split("listening on ")[1].split(" ")[0];
        expect(path.dirname(socket)).toBe(tmpdir());
        expect(Buffer.byteLength(socket)).toBeLessThan(104);
        if (!await lstat(socket).then(info => info.isSocket(), () => false)) return null;
        return { service, socket, bytes: Buffer.byteLength(socket) };
      }));
      if (sockets.some(socket => !socket)) return [];
      this.localIpc.push({ phase: this.phase, singleton, sockets, removedOnExit: false });
      return sockets.map(entry => entry?.service);
    }).toEqual(services);
  }
  async state(): Promise<Fact> {
    return this.page.evaluate(() => {
      const state = (window as any).__zustandStore.getState();
      return { connected: state.isConnected, owner: state.conversationId, workspace: state.workingDirectory, model: state.currentModel,
        provider: state.currentProvider, effort: state.effortLevel, mode: state.modelSelectionMode, permission: state.permissionMode,
        defaults: state.defaultModelSelection, options: state.availableModelOptions, allowedPermissions: state.runtimeCapabilities?.permission?.available_modes,
        streaming: state.isStreaming, draft: state.draft, draftId: state.activeConversationDraftId,
        switchId: state.pendingConversationSwitchId,
        attachments: state.attachments.map((item: Fact) => ({ id: item.id, name: item.name, status: item.status })) };
    });
  }
  async settings(): Promise<Fact> {
    const { apiBaseUrl, runtimeToken } = await this.page.evaluate(() => (window as any).__MINICODE_RUNTIME__.desktop.getRuntimeConfig());
    const response = await this.page.request.get(new URL("/api/llm/settings", apiBaseUrl).toString(), {
      headers: { "X-MiniCode-Token": runtimeToken },
    });
    expect(response.status()).toBe(200);
    return response.json();
  }
  async semantic(mark: number, type: string, commandName: string) {
    await expect.poll(() => this.wire.slice(mark).some(frame => frame.outbound && frame.type === type)).toBe(true);
    const command = this.wire.slice(mark).find(frame => frame.outbound && frame.type === type)!;
    await expect.poll(() => this.wire.some(frame => !frame.outbound && frame.type === "command.result" && frame.command === commandName
      && frame.client_command_id === command.client_command_id && ["success", "info"].includes(frame.level))).toBe(true);
    return command;
  }
  async selection(model: string, effort: string, mode?: string) {
    await expect.poll(() => this.state().then(state => ({ model: state.model, effort: state.effort, ...(mode ? { mode: state.mode } : {}) })))
      .toEqual({ model, effort, ...(mode ? { mode } : {}) });
  }
  async firstConversation() {
    const mark = this.wire.length;
    // Fixture setup uses the existing production action: it issues conversation.create through the real outbox/WS/repository.
    // Model/effort/permission changes and later conversation navigation use visible UI controls only. No setState or fake events.
    await this.page.evaluate(workspace => {
      void (window as any).__zustandStore.getState().createConversation({ bindWorkspace: true, workspaceRoot: workspace, appMode: "cowork" });
    }, this.workspace);
    const created = await this.semantic(mark, "conversation.create", "conversation.create");
    await expect.poll(() => this.state().then(state => ({ owner: state.owner, workspace: path.resolve(state.workspace).toLowerCase() })))
      .toEqual({ owner: created.conversation_id, workspace: path.resolve(this.workspace).toLowerCase() });
    return created.conversation_id as string;
  }
  async rename(title: string) {
    const mark = this.wire.length;
    await this.page.locator('.mc-header-thread-title[aria-haspopup="menu"], button[aria-label="聊天操作"][aria-haspopup="menu"]').click();
    await this.page.getByRole("menuitem", { name: "重命名", exact: true }).click();
    const dialog = this.page.getByRole("dialog", { name: "重命名聊天", exact: true });
    await dialog.getByRole("textbox").fill(title); await dialog.getByRole("button", { name: "保存", exact: true }).click();
    await this.semantic(mark, "conversation.rename", "conversation.rename");
    await expect(this.page.locator('[data-session-row="true"]').getByRole("button", { name: title, exact: true }).first()).toBeVisible();
  }
  async switchConversation(title: string, owner: string) {
    await this.page.locator('[data-session-row="true"]').getByRole("button", { name: title, exact: true }).first().click();
    await expect.poll(() => this.state().then(state => state.owner)).toBe(owner);
  }
  async power() {
    const trigger = this.page.getByRole("button", { name: /^模型与推理强度：/ });
    if (await trigger.getAttribute("aria-expanded") === "false") await trigger.click();
    const menu = this.page.getByRole("menu", { name: "模型与推理强度", exact: true });
    await expect(menu).toBeVisible();
    const slider = this.page.getByRole("menuitem", { name: "推理强度", exact: true });
    // A quick reopen can retain the model list until the close timer resets it.
    const list = menu.getByRole("group", { name: "选择模型", exact: true });
    if (await list.isVisible()) await list.getByRole("menuitemradio", { checked: true }).click();
    await expect(slider).toBeVisible(); return slider;
  }
  async models() {
    await this.power();
    await this.page.getByRole("menuitem", { name: "选择模型", exact: true }).click();
    await expect(this.page.getByRole("group", { name: "选择模型", exact: true })).toBeVisible();
  }
  async chooseModel(model: string, effort: string, screenshot?: string) {
    const mark = this.wire.length; await this.models(); if (screenshot) await this.capture(screenshot);
    await this.page.getByRole("menuitemradio", { name: model, exact: true }).click();
    const command = await this.semantic(mark, "llm.model.set", "model.set");
    expect(command).toMatchObject({ model, selection_mode: "model" }); await this.selection(model, effort, "model");
  }
  async extremeEffort(key: "Home" | "End", effort: string) {
    const mark = this.wire.length, state = await this.state(), model = state.model;
    const levels = state.options.find((option: Fact) => option.model === model).reasoningEffortLevels as string[];
    const current = levels.indexOf(state.effort);
    const steps = key === "Home" ? current : levels.length - 1 - current;
    const control = await this.power();
    for (let index = 0; index < steps; index++) await control.press(key === "Home" ? "ArrowLeft" : "ArrowRight");
    await this.semantic(mark, "llm.config.set", "effort"); await this.selection(model, effort, "model");
  }
  async record(owner: string, name: string) {
    const manifest = JSON.parse(await readFile(path.join(this.profile, "data/conversations", `${owner}.manifest.json`), "utf8"));
    this.records.push({ phase: this.phase, name, owner, manifest }); return manifest.metadata as Fact;
  }
  async probe(key: string, model: string, effort: string) {
    const state = await this.state(), mark = this.wire.length, before = this.provider.requests.length;
    const content = `MODEL_PERMISSION_QA:${key}`;
    await this.input().fill(content);
    await expect.poll(() => this.state().then(state => state.draft)).toBe(content);
    const send = this.page.locator(".composer-container:visible").getByRole("button", { name: "发送", exact: true });
    await send.click();
    const owner = state.owner ?? (await this.semantic(mark, "conversation.create", "conversation.create")).conversation_id;
    const sent = await this.semantic(mark, "user_message", "user_message");
    expect(sent).toMatchObject({ conversation_id: owner, content: expect.stringContaining(content) });
    await expect.poll(() => this.provider.requests.slice(before).some(request => request.main && request.caseKey === key), { timeout: 30_000 }).toBe(true);
    const request = this.provider.requests.slice(before).find(request => request.main && request.caseKey === key)!;
    expect(request.body).toMatchObject({ model, reasoning_effort: effort });
    await expect.poll(() => this.wire.slice(mark).some(frame => frame.type === "item.completed" && frame.conversation_id === owner
      && frame.item?.type === "agent_message" && frame.item.text === `MODEL_PERMISSION_COMPLETE:${key}`), { timeout: 30_000 }).toBe(true);
    await expect(this.page.getByText(`MODEL_PERMISSION_COMPLETE:${key}`, { exact: true })).toBeVisible();
    await expect.poll(() => this.state().then(state => state.streaming)).toBe(false);
    await expect(this.page.getByText(/已安排压缩上下文/)).toHaveCount(0);
    return request;
  }
  async permissions() { await this.page.getByRole("button", { name: "更改权限", exact: true }).click(); }
  async fullAccess(accept: boolean, screenshot?: string) {
    const before = await this.state(), mark = this.wire.length;
    await this.permissions(); await this.page.getByRole("option", { name: "完全访问权限", exact: true }).click();
    const dialog = this.page.getByRole("dialog", { name: "要开启完整访问权限吗？", exact: true });
    await expect(dialog.getByText("文件和文件夹", { exact: true })).toBeVisible();
    await expect(dialog.getByText("终端命令", { exact: true })).toBeVisible();
    await expect(dialog.getByText("互联网和已连接的应用", { exact: true })).toBeVisible();
    if (screenshot) await this.capture(screenshot);
    await dialog.getByRole("button", { name: accept ? "确认" : "取消", exact: true }).click();
    if (accept) { await this.semantic(mark, "conversation.permission_mode.set", "conversation.permission_mode.set"); await expect.poll(() => this.state().then(state => state.permission)).toBe("bypass"); }
    else { expect(this.wire.slice(mark).filter(frame => frame.outbound && frame.type === "conversation.permission_mode.set")).toEqual([]); expect((await this.state()).permission).toBe(before.permission); }
    await expect(this.input()).toHaveText(before.draft);
  }
  input() { return this.page.locator(".composer-input-region").getByRole("textbox", { name: "消息输入", exact: true }); }
  async attach(name: string) {
    const files = await this.page.evaluateHandle(name => {
      const data = new DataTransfer(); data.items.add(new File(["model menu draft attachment"], name, { type: "text/plain" })); return data;
    }, name);
    await this.page.locator(".composer-container:visible").dispatchEvent("drop", { dataTransfer: files });
    await files.dispose();
    await expect.poll(() => this.state().then(state => state.attachments)).toMatchObject([{ name, status: "ready" }]);
    return (await this.state()).attachments;
  }
  async capture(name: string) {
    await this.page.evaluate(async () => {
      await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
      await Promise.allSettled(document.getAnimations().filter(animation => animation.playState === "running"
        && animation.effect?.getComputedTiming().iterations !== Infinity).map(animation => animation.finished));
    });
    const styles = await this.page.locator('.composer-model-select,.composer-model-menu,.composer-model-options,.composer-model-option,.composer-menu-choice,.composer-permission-btn,.mc-dialog-panel').evaluateAll(elements => elements.map(element => {
      const css = getComputedStyle(element); return { className: element.className, label: element.getAttribute("aria-label"), text: element.textContent,
        font: css.fontFamily, fontSize: css.fontSize, fontWeight: css.fontWeight, lineHeight: css.lineHeight,
        color: css.color, background: css.backgroundColor, padding: css.padding, gap: css.gap, maxHeight: css.maxHeight,
        radius: css.borderRadius, disabled: element instanceof HTMLButtonElement ? element.disabled : null, rect: element.getBoundingClientRect().toJSON(),
        icons: [...element.querySelectorAll("svg")].map(icon => ({ source: icon.getAttribute("data-source-icon"), viewBox: icon.getAttribute("viewBox"), rect: icon.getBoundingClientRect().toJSON() })) };
    }));
    const png = await this.app.evaluate(async ({ BrowserWindow }) => (await BrowserWindow.getAllWindows()[0].capturePage()).toPNG().toString("base64"));
    await writeFile(path.join(this.evidence, name), Buffer.from(png, "base64"));
    await writeFile(path.join(this.evidence, name.replace(/\.png$/, ".json")), JSON.stringify({ phase: this.phase, selection: await this.state(), styles,
      dpr: await this.page.evaluate(() => devicePixelRatio) }, null, 2));
    this.screenshots.push(name);
  }
  async checkHidden() {
    const native = await this.app.evaluate(({ BrowserWindow }) => ({ visible: BrowserWindow.getAllWindows().map(window => window.isVisible()),
      windows: BrowserWindow.getAllWindows().map(window => ({ bounds: window.getBounds(), zoom: window.webContents.getZoomFactor() })) }));
    expect(native.visible).toEqual([false]); this.native.push({ phase: this.phase, ...native });
  }
  async close() {
    if (this.closed) return;
    try {
      await this.checkHidden();
    } finally {
      await this.app.close();
      this.closed = true;
    }
    const ipc = this.localIpc.find(entry => entry.phase === this.phase);
    if (!ipc) return;
    for (const socket of [ipc.singleton, ...ipc.sockets.map((entry: Fact) => entry.socket)]) {
      await expect(lstat(socket)).rejects.toMatchObject({ code: "ENOENT" });
    }
    ipc.removedOnExit = true;
  }
  async scenario(name: string, action: () => Promise<void>) { this.currentScenario = name; await action(); this.checks.push({ name, status: "passed", phase: this.phase }); }
  async save(scenarios: string[]) {
    await this.close(); await this.provider.close();
    const rawProfile = path.join(this.evidence, "saved-profile"); await mkdir(rawProfile, { recursive: true });
    for (const name of ["settings.json", "desktop-preferences.json", "data"]) await cp(path.join(this.profile, name), path.join(rawProfile, name), { recursive: true });
    const checks = scenarios.map(name => this.checks.find(check => check.name === name) || { name, status: name === this.currentScenario ? "failed" : "skipped" });
    await Promise.all([
      writeFile(path.join(this.evidence, "wire.json"), JSON.stringify(this.wire, null, 2)),
      writeFile(path.join(this.evidence, "provider-requests.json"), JSON.stringify(this.provider.requests, null, 2)),
      writeFile(path.join(this.evidence, "provider-responses.json"), JSON.stringify(this.provider.responses, null, 2)),
      writeFile(path.join(this.evidence, "repository-records.json"), JSON.stringify(this.records, null, 2)),
      writeFile(path.join(this.evidence, "desktop-output.json"), JSON.stringify(this.desktopOutput, null, 2)),
      writeFile(path.join(this.evidence, "renderer-warnings.json"), JSON.stringify(this.rendererWarnings, null, 2)),
      writeFile(path.join(this.evidence, "verdict.json"), JSON.stringify({ passed: this.passed, controlledProviderHttpOnly: true, profile: this.profile, workspace: this.workspace,
        rawProfile, checks, failedScenario: this.passed ? null : this.currentScenario, pageErrors: this.pageErrors, native: this.native, localIpc: this.localIpc, screenshots: this.screenshots }, null, 2)),
    ]);
    await rm(this.profile, { recursive: true }); await rm(this.workspace, { recursive: true });
  }
}

async function prepare(name: string, fixture: Fact): Promise<DesktopRun> {
  const profile = await realpath(await mkdtemp(path.join(tmpdir(), `minicode-${name}-qa-`)));
  const workspace = await realpath(await mkdtemp(path.join(tmpdir(), `minicode-${name}-work-`))), evidence = path.join(evidenceRoot, name);
  await mkdir(path.join(profile, "data"), { recursive: true }); await mkdir(evidence, { recursive: true });
  const provider = new ControlledProvider(fixture.llm.custom.available_models), url = await provider.start();
  fixture.llm.custom.base_url = url; fixture.llm.custom.wire_api = "chat"; fixture.llm.custom.api_key = "fixture-model-control";
  fixture.agent = { code_mode_only: true }; fixture.memory = { enabled: false };
  await writeFile(path.join(profile, "settings.json"), JSON.stringify(fixture, null, 2));
  await writeFile(path.join(profile, "desktop-preferences.json"), JSON.stringify({ localeOverride: "zh-CN", questionNotifications: false, turnCompletionNotifications: "never" }));
  await writeFile(path.join(profile, "data/active_workspace.json"), JSON.stringify({ root: workspace }));
  await writeFile(path.join(profile, "data/trusted_workspaces.json"), JSON.stringify({ version: 1, roots: [workspace] }));
  await writeFile(path.join(workspace, "model-control-fact.txt"), "Owned model-control fixture workspace\n");
  await writeFile(path.join(evidence, "input-settings.json"), JSON.stringify(fixture, null, 2));
  return new DesktopRun(profile, workspace, evidence, provider);
}

test("Model defaults, supported effort and Full access through the actual offscreen desktop", async () => {
  test.setTimeout(240_000);
  const scenarios = ["unsupported effort uses new model default", "supported effort is preserved", "reset restores project model/effort and selection mode",
    "Full access cancel/accept/reselect preserves draft", "conversation selection and draft ownership", "cold repository restore of both model pairs and modes",
    "keyboard focus and rejected model preserve the authoritative selection"];
  const run = await prepare("model-defaults", providerConfig());
  let ownerA = "", ownerB = "", attachments: Fact[] = [];
  try {
    await run.launch(); ownerA = await run.firstConversation(); await run.selection(modelA, "medium");
    const canonicalWorkspace = (await run.state()).workspace;
    const settings = await run.settings();
    const providerId = settings.active_custom_provider_id;
    expect(providerId).toEqual(expect.any(String));
    expect(providerId).toBeTruthy();
    expect(providerId).not.toBe("custom");
    expect(settings.active_provider_id).toBe(providerId);
    await expect.poll(() => run.state().then(state => state.defaults)).toMatchObject({ provider: providerId, model: modelA, reasoningEffort: "medium", conversationId: ownerA, workingDirectory: canonicalWorkspace });
    await run.capture("01-initial-model-a-medium.png");
    await run.scenario(scenarios[0], async () => {
      await run.chooseModel(modelB, "low", "02-model-list-project-default.png"); await run.capture("03-model-b-low-slider.png");
      const record = await run.record(ownerA, "unsupported-to-b-low"); expect(record.model_selection).toMatchObject({ model: modelB, reasoning_effort: "low", selection_mode: "model" });
      await run.probe("unsupported_warm", modelB, "low");
    });
    await run.scenario(scenarios[1], async () => {
      await run.chooseModel(modelA, "low"); await run.extremeEffort("End", "high"); await run.capture("04-model-a-high-slider.png");
      await run.chooseModel(modelB, "high", "05-supported-model-switch-list.png"); await run.capture("06-model-b-high-preserved.png");
      expect((await run.record(ownerA, "supported-b-high")).model_selection).toMatchObject({ model: modelB, reasoning_effort: "high", selection_mode: "model" });
      await run.probe("supported_warm", modelB, "high");
    });
    await run.scenario(scenarios[2], async () => {
      const mark = run.wire.length; await run.models();
      await run.capture("07-before-project-default.png"); await run.page.getByRole("menuitemradio", { name: "默认", exact: true }).click();
      expect(await run.semantic(mark, "llm.model.set", "model.set")).toMatchObject({ selection_mode: "default" }); await run.selection(modelA, "medium", "default");
      await run.capture("08-project-default-a-medium-slider.png"); await run.models();
      await expect(run.page.getByRole("menuitemradio", { name: "默认", exact: true })).toHaveAttribute("aria-checked", "true");
      await expect(run.page.getByText("推荐模型集", { exact: true })).toBeVisible(); await run.capture("09-default-option-selected.png");
      await run.page.getByRole("group", { name: "选择模型", exact: true }).press("Escape");
      await run.probe("default_warm", modelA, "medium");
      expect((await run.record(ownerA, "project-default-persisted")).model_selection).toMatchObject({ model: modelA, reasoning_effort: "medium", selection_mode: "default" });
      expect(JSON.parse(await readFile(path.join(run.profile, "settings.json"), "utf8")).llm.custom).toMatchObject({ model: modelA, reasoning_effort: "medium" });
    });
    await run.scenario(scenarios[3], async () => {
      attachments = await run.attach("model-permission-draft.txt");
      await run.input().fill("UNSENT_PERMISSION_DRAFT"); await run.permissions();
      await expect(run.page.getByRole("option", { name: "请求批准", exact: true })).toBeVisible();
      await run.capture("10-default-permission-menu.png"); await run.page.getByRole("option", { name: "请求批准", exact: true }).press("Escape");
      await run.fullAccess(false, "11-full-access-cancel-dialog.png"); await run.fullAccess(true, "12-full-access-accept-dialog.png");
      await run.permissions(); await run.capture("13-current-full-access-menu.png"); await run.page.getByRole("option", { name: "完全访问权限", exact: true }).press("Escape");
      await run.fullAccess(false, "14-current-full-access-reconfirm-dialog.png");
      const expectedDefault = (await run.state()).allowedPermissions.find((mode: string) => mode !== "bypass"), mark = run.wire.length;
      await run.permissions(); await run.page.getByRole("option", { name: "请求批准", exact: true }).click();
      await run.semantic(mark, "conversation.permission_mode.set", "conversation.permission_mode.set"); await expect.poll(() => run.state().then(state => state.permission)).toBe(expectedDefault);
      await expect(run.input()).toHaveText("UNSENT_PERMISSION_DRAFT"); await run.capture("15-default-permission-draft-restored.png");
      expect((await run.state()).attachments).toEqual(attachments);
    });
    await run.scenario(scenarios[4], async () => {
      await run.rename("MODEL_QA_OWNER_A"); await run.input().fill("UNSENT_MODEL_OWNER_A");
      const project = path.basename(canonicalWorkspace);
      const projectSection = run.page.getByRole("region", { name: `工作区 ${project}`, exact: true });
      await projectSection.getByRole("button", { name: project, exact: true }).hover();
      await projectSection.getByRole("button", { name: `在 ${project} 中开始新聊天`, exact: true }).click();
      await expect.poll(() => run.state().then(({ owner, workspace, draftId, switchId, attachments, draft }) =>
        ({ owner, workspace, draftId, switchId, attachments, draft })))
        .toEqual({ owner: null, workspace: canonicalWorkspace, draftId: expect.any(String), switchId: null, attachments: [], draft: "" });
      await run.probe("owner_b_initial", modelA, "medium"); ownerB = (await run.state()).owner;
      await run.selection(modelA, "medium"); await run.chooseModel(modelB, "low"); await run.extremeEffort("End", "high"); await run.probe("owner_b_warm", modelB, "high");
      await run.rename("MODEL_QA_OWNER_B"); await run.input().fill("UNSENT_MODEL_OWNER_B"); await run.power(); await run.capture("16-second-owner-b-high.png");
      await run.switchConversation("MODEL_QA_OWNER_A", ownerA); await run.selection(modelA, "medium", "default");
      await expect(run.input()).toHaveText("UNSENT_MODEL_OWNER_A"); await run.capture("17-first-owner-default-draft.png");
      expect((await run.state()).attachments).toEqual(attachments);
      await run.switchConversation("MODEL_QA_OWNER_B", ownerB); await run.selection(modelB, "high", "model");
      await expect(run.input()).toHaveText("UNSENT_MODEL_OWNER_B");
      expect((await run.state()).attachments).toEqual([]);
      await run.record(ownerA, "warm-owner-a-final"); await run.record(ownerB, "warm-owner-b-final");
    });
    await run.scenario(scenarios[5], async () => {
      await run.close(); run.phase = "cold"; await run.launch();
      await run.switchConversation("MODEL_QA_OWNER_A", ownerA); await run.selection(modelA, "medium", "default");
      await expect.poll(() => run.state().then(state => state.defaults.conversationId)).toBe(ownerA);
      await expect(run.input()).toHaveText("UNSENT_MODEL_OWNER_A"); expect((await run.state()).attachments).toEqual(attachments);
      await run.models(); await expect(run.page.getByRole("menuitemradio", { name: "默认", exact: true })).toHaveAttribute("aria-checked", "true"); await run.capture("18-cold-owner-a-project-default.png");
      expect((await run.record(ownerA, "cold-owner-a-restored")).model_selection).toMatchObject({ model: modelA, reasoning_effort: "medium", selection_mode: "default" });
      await run.probe("owner_a_cold", modelA, "medium");
      await run.switchConversation("MODEL_QA_OWNER_B", ownerB); await run.selection(modelB, "high", "model");
      await expect(run.input()).toHaveText("UNSENT_MODEL_OWNER_B"); expect((await run.state()).attachments).toEqual([]);
      await expect.poll(() => run.state().then(state => state.defaults.conversationId)).toBe(ownerB); await run.power(); await run.capture("19-cold-owner-b-explicit-high.png");
      expect((await run.record(ownerB, "cold-owner-b-restored")).model_selection).toMatchObject({ model: modelB, reasoning_effort: "high", selection_mode: "model" });
      await run.probe("owner_b_cold", modelB, "high");
    });
    await run.scenario(scenarios[6], async () => {
      await run.switchConversation("MODEL_QA_OWNER_A", ownerA); await run.input().fill("UNSENT_REJECTED_MODEL_DRAFT");
      await run.models(); await run.page.getByRole("group", { name: "选择模型", exact: true }).press("Escape");
      await expect(run.page.getByRole("button", { name: /^模型与推理强度：/ })).toBeFocused();
      await (await run.power()).press("Enter"); await expect(run.page.getByRole("button", { name: /^模型与推理强度：/ })).toBeFocused();
      const before = await run.state(), mark = run.wire.length;
      // An unavailable model cannot be selected in the UI. Exercise its real command rejection via the production action.
      const accepted = await run.page.evaluate(() => (window as any).__zustandStore.getState().setModelSelection({ mode: "model", model: "unavailable-audit-model" }));
      expect(accepted).toBe(false);
      const command = run.wire.slice(mark).find(frame => frame.outbound && frame.type === "llm.model.set")!;
      await expect.poll(() => run.wire.slice(mark).some(frame => frame.type === "command.result" && frame.client_command_id === command.client_command_id && frame.level === "error")).toBe(true);
      await run.selection(before.model, before.effort, before.mode); await expect(run.input()).toHaveText(before.draft);
      expect((await run.state()).attachments).toEqual(before.attachments);
    });
    expect(run.pageErrors).toEqual([]); run.passed = true;
  } finally { await run.save(scenarios); }
});

test("Hidden API effort remains reachable with single and provider-defined visible levels", async () => {
  test.setTimeout(150_000);
  for (const visible of [["low", "focused"], ["focused"]]) {
    const fixture = providerConfig();
    fixture.llm.custom.model_metadata[modelA].reasoning_effort_levels = ["low", "medium", "focused"];
    const run = await prepare(`hidden-effort-${visible.length}`, fixture);
    const scenarios = ["hidden effort stays unchanged until explicit selection"];
    await writeFile(path.join(run.profile, "desktop-preferences.json"), JSON.stringify({
      localeOverride: "zh-CN", enabledReasoningEfforts: visible, questionNotifications: false, turnCompletionNotifications: "never",
    }));
    try {
      await run.launch(); await run.firstConversation(); await run.selection(modelA, "medium");
      await run.scenario(scenarios[0], async () => {
        const mark = run.wire.length;
        await run.page.locator(".composer-model-select").click();
        const control = run.page.getByRole("menuitem", { name: "推理强度", exact: true });
        await expect(control).toBeVisible();
        await expect(run.page.locator(".composer-effort-dot")).toHaveCount(visible.length);
        await expect(run.page.locator('.composer-effort-dot[data-selected="true"]')).toHaveCount(0);
        await expect(run.page.locator(".composer-effort-thumb-rail")).toBeHidden();
        expect(await run.page.locator(".composer-effort-thumb-input").getAttribute("aria-valuenow")).toBeNull();
        expect(await run.page.locator(".composer-effort-root").innerHTML()).not.toMatch(/NaN|Infinity/);
        await run.selection(modelA, "medium");
        expect(run.wire.slice(mark).filter(frame => frame.outbound && frame.type === "llm.config.set")).toEqual([]);
        await run.capture("01-hidden-current-effort.png");
        for (const _level of visible) await control.press("ArrowRight");
        await run.semantic(mark, "llm.config.set", "effort");
        await run.selection(modelA, "focused", "model");
        await expect(run.page.locator(".composer-effort-thumb-input")).toHaveAttribute("aria-valuenow", String(visible.length - 1));
        expect(await run.page.locator(".composer-effort-root").innerHTML()).not.toMatch(/NaN|Infinity/);
        await run.capture("02-explicit-focused-effort.png");
        await control.press("Enter");
        await run.probe(`focused_${visible.length}`, modelA, "focused");
        await expect.poll(() => run.page.evaluate(() => (window as any).__zustandStore.getState().composerDraftStoragePending)).toBe(false);
        expect(JSON.parse(await readFile(path.join(run.profile, "desktop-preferences.json"), "utf8")).enabledReasoningEfforts).toEqual(visible);
      });
      expect(run.pageErrors).toEqual([]); run.passed = true;
    } finally { await run.save(scenarios); }
  }
});

test("Ultra and Full access have separate Continue, Full access and close choices in an isolated profile", async () => {
  test.setTimeout(150_000);
  const scenarios = ["closing Ultra confirmation does not change effort or permission", "Continue applies a real restricted mode before Ultra", "Use Full access keeps bypass and applies Ultra"];
  const fixture = providerConfig(), model = "audit-ultra-model";
  fixture.llm.custom.model = model; fixture.llm.custom.reasoning_effort = "high"; fixture.llm.custom.available_models = [model];
  fixture.llm.custom.model_metadata = { [model]: { reasoning_effort_levels: ["high", "ultra"], default_reasoning_effort: "high", context_window: 65536, max_output_tokens: 4096 } };
  const run = await prepare("ultra-permissions", fixture);
  try {
    await run.launch(); const owner = await run.firstConversation(); await run.selection(model, "high");
    await run.input().fill("UNSENT_ULTRA_PERMISSION_DRAFT"); await run.fullAccess(true);
    const dialog = () => run.page.getByRole("dialog", { name: "要在完整访问权限下使用 Ultra 吗？", exact: true });
    await run.scenario(scenarios[0], async () => {
      const mark = run.wire.length; await (await run.power()).press("ArrowRight"); await expect(dialog()).toBeVisible(); await run.capture("01-ultra-full-access-close-dialog.png");
      await dialog().press("Escape"); await expect(dialog()).toHaveCount(0); await run.selection(model, "high");
      expect((await run.state()).permission).toBe("bypass");
      expect(run.wire.slice(mark).filter(frame => frame.outbound && ["llm.config.set", "conversation.permission_mode.set"].includes(frame.type))).toEqual([]);
      await expect(run.input()).toHaveText("UNSENT_ULTRA_PERMISSION_DRAFT");
    });
    await run.scenario(scenarios[1], async () => {
      const mark = run.wire.length, expectedDefault = (await run.state()).allowedPermissions.find((mode: string) => mode !== "bypass");
      await (await run.power()).press("ArrowRight"); await expect(dialog().getByRole("button", { name: "继续", exact: true })).toBeEnabled();
      await run.capture("02-ultra-continue-restricted-dialog.png"); await dialog().getByRole("button", { name: "继续", exact: true }).click();
      await run.semantic(mark, "conversation.permission_mode.set", "conversation.permission_mode.set"); await run.semantic(mark, "llm.config.set", "effort"); await run.selection(model, "ultra", "model");
      expect((await run.state()).permission).toBe(expectedDefault);
      expect(run.wire.slice(mark).filter(frame => frame.outbound && ["conversation.permission_mode.set", "llm.config.set"].includes(frame.type)).map(frame => frame.type))
        .toEqual(["conversation.permission_mode.set", "llm.config.set"]);
      await expect(run.input()).toHaveText("UNSENT_ULTRA_PERMISSION_DRAFT"); await run.capture("03-ultra-with-restricted-permission.png");
      expect((await run.record(owner, "restricted-ultra")).model_selection).toMatchObject({ model, reasoning_effort: "ultra", selection_mode: "model" });
    });
    await run.scenario(scenarios[2], async () => {
      await run.extremeEffort("Home", "high"); await run.fullAccess(true);
      const mark = run.wire.length; await (await run.power()).press("ArrowRight"); await expect(dialog()).toBeVisible(); await run.capture("04-ultra-use-full-access-dialog.png");
      await dialog().getByRole("button", { name: "使用完整访问权限", exact: true }).click(); await run.semantic(mark, "llm.config.set", "effort"); await run.selection(model, "ultra", "model");
      expect((await run.state()).permission).toBe("bypass"); expect(run.wire.slice(mark).filter(frame => frame.outbound && frame.type === "conversation.permission_mode.set")).toEqual([]);
      await expect(run.input()).toHaveText("UNSENT_ULTRA_PERMISSION_DRAFT"); await run.capture("05-ultra-with-full-access-draft.png");
      await run.probe("ultra_full_access", model, "ultra"); await run.record(owner, "full-access-ultra");
    });
    expect(run.pageErrors).toEqual([]); run.passed = true;
  } finally { await run.save(scenarios); }
});
