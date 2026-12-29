/** Only model replies are controlled; desktop, sidecar, tools, journal, WS and UI are production code. */
import { _electron, expect, test as base, type ElectronApplication, type Page } from "@playwright/test";
import { createRequire } from "node:module";
import { execFileSync } from "node:child_process";
import { createServer } from "node:http";
import { createServer as portServer } from "node:net";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { lstat, mkdir, mkdtemp, open, realpath, rm, writeFile } from "node:fs/promises";
import { devNull, tmpdir } from "node:os";
import path from "node:path";
import { installNativeContextMenuProbe } from "./fixtures/native-context-menu";
import { isolatedElectronArgs, electronFrontendEnv, frontendFile } from "./fixtures/electron";
import { pathToFileURL } from "node:url";

type Fact = Record<string, any>;
const root = path.resolve(import.meta.dirname, "../../..");
const model = "control-loopback";
const questionArgs = { questions: [
  { id: "area", header: "Area", question: "Which area should the harness verify?", options: [
    { label: "Parser", description: "Read and edit a real file." }, { label: "Runner", description: "Execute a real command." },
  ] },
  { id: "detail", header: "Detail", question: "Which evidence should be retained?", options: [
    { label: "File bytes", description: "Retain the exact file contents." }, { label: "Exit status", description: "Retain the actual exit code." },
  ] },
] };
const text = (message: Fact): string => typeof message.content === "string" ? message.content : (message.content || []).map((part: Fact) => part.text || "").join("\n");

class ControlledProvider {
  readonly requests: Fact[] = [];
  readonly counts = new Map<string, number>();
  readonly server = createServer(async (request, response) => {
    if (request.method === "GET") { response.setHeader("content-type", "application/json"); response.end(JSON.stringify({ data: [{ id: model, object: "model" }] })); return; }
    const bytes = []; for await (const chunk of request) bytes.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(bytes).toString("utf8"));
    const user = body.messages.filter((item: Fact) => item.role === "user").map(text)
      .findLast((value: string) => /HARNESS_(?:PLAN|CANCEL_INPUT|CANONICAL_INPUT|CONTEXT_RESET|SIDE_CHAT|SIDEBAR_FORK|LINKED_CHAT)|PLEASE IMPLEMENT THIS PLAN:/.test(value)) || "";
    const route = user.includes("PLEASE IMPLEMENT THIS PLAN:") ? "implement" : /HARNESS_PLAN/.test(user) ? "plan"
      : /HARNESS_CANCEL_INPUT/.test(user) ? "cancel" : /HARNESS_CANONICAL_INPUT/.test(user) ? "input"
      : /HARNESS_CONTEXT_RESET/.test(user) ? "context" : /HARNESS_SIDE_CHAT/.test(user) ? "side"
      : /HARNESS_LINKED_CHAT/.test(user) ? "linked-chat"
      : /HARNESS_SIDEBAR_FORK/.test(user) ? "sidebar-fork"
      : body.messages.some((item: Fact) => ["developer", "system"].includes(item.role) && text(item).includes("Previous context window id:")) ? "context-followup" : "auxiliary";
    const tools = body.tools?.map((tool: Fact) => tool.function.name) || [];
    const index = this.counts.get(route) || 0; this.counts.set(route, index + 1);
    this.requests.push({ route, index, tools, messages: body.messages });
    let content = "", calls: Fact[] = [];
    if (!tools.length || route === "auxiliary") content = "Codex control audit";
    else if ((route === "input" || route === "cancel") && index === 0) {
      if (!tools.includes("request_user_input")) {
        response.writeHead(400, { "content-type": "application/json" }); response.end(JSON.stringify({ error: { message: "Canonical input missing from actual provider schema" } })); return;
      }
      calls = [{ id: `control-${route}`, type: "function", function: { name: "request_user_input", arguments: JSON.stringify(questionArgs) } }];
    } else if (route === "input") content = "HARNESS_INPUT_COMPLETE";
    else if (route === "cancel") content = "HARNESS_CANCEL_MUST_NOT_CONTINUE";
    else if (route === "plan") content = "<proposed_plan>\nHARNESS_PLAN_BODY\n- Read a real file.\n- Retain actual results.\n</proposed_plan>";
    else if (route === "implement") content = "HARNESS_PLAN_IMPLEMENTED\n\n**Semantic reply** with [documentation](https://example.test/docs).\n\n```ts\nconst value = 1;\nconsole.log(value);\n```\n\n| Name | Value |\n| --- | --- |\n| One | Two |";
    else if (route === "context" && index === 0) calls = [{ id: "context-inspect", type: "function", function: { name: "exec",
      arguments: JSON.stringify({ code: `text(await tools.get_context_remaining({})); text(await tools.exec_command(${JSON.stringify({
        cmd: process.platform === "win32" ? "Get-Content -LiteralPath context-fact.txt" : "cat context-fact.txt", login: false,
      })}));`, yield_time_ms: 10000 }) } }];
    else if (route === "context") calls = [{ id: "context-window-reset", type: "function", function: { name: "new_context", arguments: "{}" } }];
    else if (route === "context-followup") content = "HARNESS_CONTEXT_WINDOW_COMPLETE";
    else if (route === "linked-chat") content = "HARNESS_LINKED_CHAT_READY";
    else if (route === "sidebar-fork") content = "HARNESS_SIDEBAR_FORK_READY";
    else if (route === "side") content = "HARNESS_SIDE_CHAT_COMPLETE";
    response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
    const delta = calls.length ? { tool_calls: calls.map((call, index) => ({ index, ...call })) } : { content };
    response.write(`data: ${JSON.stringify({ id: `response-${route}-${index}`, object: "chat.completion.chunk", choices: [{ index: 0, delta, finish_reason: null }] })}\n\n`);
    response.write(`data: ${JSON.stringify({ id: `response-${route}-${index}`, object: "chat.completion.chunk", choices: [{ index: 0, delta: {}, finish_reason: calls.length ? "tool_calls" : "stop" }] })}\n\n`);
    response.end("data: [DONE]\n\n");
  });
  async start() { return "http://127.0.0.1:" + await listen(this.server); }
  async close() {
    if (!this.server.listening) return;
    const closed = new Promise<void>((resolve, reject) => this.server.close(error => error ? reject(error) : resolve()));
    this.server.closeAllConnections();
    await closed;
  }
}

async function listen(server: ReturnType<typeof portServer>) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return (server.address() as { port: number }).port;
}

async function port() {
  const server = portServer();
  try { return await listen(server); }
  finally {
    if (server.listening) await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }
}

// Playwright runs fixture teardown even when it interrupts a timed-out test body.
type Cleanup = () => Promise<void>;
const test = base.extend<{ onCleanup: (action: Cleanup) => void }>({
  onCleanup: async ({}, use) => {
    const actions: Cleanup[] = [];
    try { await use(action => actions.push(action)); }
    finally {
      const errors: unknown[] = [];
      for (const action of actions.reverse()) {
        try { await action(); }
        catch (error) { errors.push(error); }
      }
      if (errors.length) throw new AggregateError(errors, "Control test cleanup failed\n" + errors.join("\n"));
    }
  },
});

type DesktopProcess = ReturnType<ElectronApplication["process"]>;

function desktopRunning(child: DesktopProcess) {
  if (child.exitCode === null && child.signalCode === null) return true;
  if (!child.pid || process.platform === "win32") return false;
  // Playwright launches Electron in a dedicated group, separate from the worker.
  try { return process.kill(-child.pid, 0); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
    throw error;
  }
}

async function closeDesktop(app: ElectronApplication, child: DesktopProcess) {
  let timeout: NodeJS.Timeout | undefined;
  try {
    await Promise.race([app.close(), new Promise<never>((_, reject) => {
      timeout = setTimeout(() => reject(new Error("Electron close timed out")), 4_000);
    })]);
  } finally {
    clearTimeout(timeout);
    for (let i = 0; i < 40 && desktopRunning(child); i++) await delay(25);
    if (desktopRunning(child) && child.pid && child.pid > 1) {
      try {
        if (process.platform === "win32") execFileSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], { windowsHide: true, timeout: 2_000 });
        else process.kill(-child.pid, "SIGKILL");
      } catch (error) {
        if (desktopRunning(child)) throw error;
      }
      for (let i = 0; i < 80 && desktopRunning(child); i++) await delay(25);
    }
  }
}

async function checkDirectory(directory: string) {
  const info = await lstat(directory);
  if (!info.isDirectory() || await realpath(directory) !== directory ||
    (root.startsWith("/Volumes/") && info.dev !== (await lstat(root)).dev)) {
    throw new Error("Expected a real directory on the project volume: " + directory);
  }
  return info;
}

type WriteEvidence = (filename: string, data: string | Buffer) => Promise<void>;

async function prepareEvidence(evidence: string): Promise<WriteEvidence> {
  // Validate the nearest existing ancestor before mkdir can follow a link.
  for (let parent = evidence; ; parent = path.dirname(parent)) {
    try { await checkDirectory(parent); break; }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT" || path.dirname(parent) === parent) throw error;
    }
  }
  await mkdir(evidence, { recursive: true });
  const directory = await checkDirectory(evidence);
  return async (filename, data) => {
    const current = await checkDirectory(evidence);
    if (current.dev !== directory.dev || current.ino !== directory.ino) throw new Error("Evidence directory changed: " + evidence);
    const file = path.join(evidence, filename);
    // Retries and concurrent jobs must never replace an earlier report or follow links.
    const handle = await open(file, "wx", 0o600);
    try {
      const target = await handle.stat();
      if (!target.isFile() || target.nlink !== 1 || target.dev !== directory.dev) {
        throw new Error("Evidence file changed: " + file);
      }
      await handle.writeFile(data);
    } finally { await handle.close(); }
  };
}

const createCapture = (writeEvidence: WriteEvidence) => async (app: ElectronApplication, page: Page, filename: string) => {
  await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  await page.evaluate(async () => {
    const transitions = document.getAnimations().filter(animation => animation.playState === "running"
      && animation.effect?.getComputedTiming().iterations !== Infinity);
    await Promise.allSettled(transitions.map(animation => animation.finished));
  });
  const styles = await page.locator('.inline-request-input').evaluateAll(elements => elements.map(element => {
    const style = getComputedStyle(element), matching: string[] = [];
    const visit = (rules: CSSRuleList) => { for (const rule of rules) {
      if (rule instanceof CSSStyleRule && element.matches(rule.selectorText) && (rule.style.borderRadius || rule.style.outline)) matching.push(rule.cssText);
      if ('cssRules' in rule) visit((rule as CSSGroupingRule).cssRules);
    } };
    for (const sheet of document.styleSheets) visit(sheet.cssRules);
    return { borderRadius: style.borderRadius, border: style.border, outline: style.outline,
      background: style.backgroundColor, fontFamily: style.fontFamily, fontSize: style.fontSize, matching };
  }));
  await writeEvidence(filename.replace(/\.png$/, '-style.json'), JSON.stringify(styles, null, 2));
  const png = await app.evaluate(async ({ BrowserWindow }) => (await BrowserWindow.getAllWindows()[0].capturePage()).toPNG().toString("base64"));
  await writeEvidence(filename, Buffer.from(png, "base64"));
};

test("Source controls, context branches and compaction through the production desktop",
  async ({ onCleanup }, testInfo) => {
    test.setTimeout(180_000);
    const parent = await realpath(tmpdir());
    await checkDirectory(parent);
    // The local runner removes Playwright's per-test output after exit.
    // Only persist evidence outside that run when the caller requests it.
    const writeEvidence = await prepareEvidence(path.resolve(
      process.env.MINICODE_CONTROL_E2E_EVIDENCE_ROOT || testInfo.outputDir,
    ));
    const capture = createCapture(writeEvidence);
    const directory = await mkdtemp(path.join(parent, "minicode-control-"));
    const identity = await lstat(directory);
    let desktop: DesktopProcess | undefined;
    onCleanup(async () => {
      const current = await lstat(directory);
      if (!current.isDirectory() || current.dev !== identity.dev || current.ino !== identity.ino ||
        await realpath(directory) !== directory || (desktop && desktopRunning(desktop))) {
        throw new Error("Control test directory changed or is still in use. Preserving " + directory);
      }
      await rm(directory, { recursive: true, maxRetries: 4 });
    });
    const profile = path.join(directory, "profile");
    const workspace = path.join(directory, "workspace");
    await mkdir(workspace);
    // Git hooks can export GIT_DIR, GIT_WORK_TREE and other paths to a different repository.
    const { ELECTRON_RUN_AS_NODE: _node, ...environment } = process.env;
    for (const name of Object.keys(environment)) if (/^GIT_/i.test(name)) delete environment[name];
    environment.GIT_CONFIG_NOSYSTEM = "1";
    environment.GIT_CONFIG_GLOBAL = devNull;
    environment.GIT_TERMINAL_PROMPT = "0";
    environment.GIT_ALLOW_PROTOCOL = "file";
    // The workspace Open in menu is offered for a real Git-backed project.
    execFileSync("git", ["-C", workspace, "init", "--template=", "-b", "main"], { windowsHide: true, env: environment });
    await mkdir(path.join(profile, "data"), { recursive: true });
    // macOS cannot nest Seatbelt profiles. Only an already externally sandboxed
    // runner can opt in, using this short-lived test profile and loopback provider.
    if (process.platform === "darwin" && process.env.MINICODE_CONTROL_E2E_EXTERNAL_SANDBOX === "1") {
      await writeFile(path.join(profile, "system.toml"), 'sandbox_mode = "external-sandbox"\n');
    }
    await writeFile(path.join(profile, "desktop-preferences.json"), JSON.stringify({ localeOverride: "zh-CN", questionNotifications: false, turnCompletionNotifications: "never" }));
    await writeFile(path.join(profile, "data/active_workspace.json"), JSON.stringify({ root: workspace }));
    await writeFile(path.join(profile, "data/trusted_workspaces.json"), JSON.stringify({ version: 1, roots: [workspace] }));
    await writeFile(path.join(workspace, "context-fact.txt"), "WINDOW_FILE_FACT\n");
    await writeFile(path.join(profile, "settings.json"), JSON.stringify({ agent: { code_mode_only: true }, memory: { enabled: false },
      feature_flags: { token_budget: true }, model_context_window: 100000 }));
    const provider = new ControlledProvider();
    const wire: Fact[] = [], pageErrors: string[] = [], checks: Fact[] = [], desktopOutput: string[] = [], rendererWarnings: string[] = [];
    onCleanup(() => writeEvidence("provider-requests.json", JSON.stringify(provider.requests, null, 2)));
    onCleanup(() => writeEvidence("wire.json", JSON.stringify(wire, null, 2)));
    onCleanup(() => writeEvidence("partial-checks.json", JSON.stringify({ checks, pageErrors }, null, 2)));
    onCleanup(() => writeEvidence("desktop-output.log", desktopOutput.join("")));
    onCleanup(() => writeEvidence("renderer-warnings.json", JSON.stringify(rendererWarnings, null, 2)));
    onCleanup(() => provider.close());
    const providerUrl = await provider.start();
    const entry = path.join(profile, "offscreen-entry.cjs");
    await writeFile(entry, `
const childProcess = require('node:child_process');
const originalSpawn = childProcess.spawn;
childProcess.spawn = function(command, args, options) {
  if (globalThis.__offscreenQa && command === '/usr/bin/open' && args?.[0] === '-R') {
    globalThis.__offscreenQa.externalCalls.push({ action: 'spawn', command, args: Array.from(args) });
    const child = new (require('node:events').EventEmitter)();
    queueMicrotask(() => child.emit('close', 0));
    return child;
  }
  return originalSpawn.apply(this, arguments);
};
require(${JSON.stringify(path.join(root, "frontend/tests/e2e/fixtures/offscreen-desktop.cjs"))});
`);
    const launching = _electron.launch({ executablePath: createRequire(path.join(root, "desktop/package.json"))("electron"),
      args: isolatedElectronArgs(entry, profile), cwd: path.join(root, "desktop"),
      env: { ...environment, MINICODE_CONFIG_DIR: path.join(profile, "config"), MINICODE_USER_DATA_DIR: profile, MINICODE_BACKEND_PORT: String(await port()), ...electronFrontendEnv(),
        MINICODE_DISABLE_HARDWARE_ACCELERATION: "1", MINICODE_SYSTEM_CONFIG_FILE: path.join(profile, "system.toml"),
        MINICODE_REQUIREMENTS_FILE: path.join(profile, "absent-requirements.toml"), MINICODE_MANAGED_SETTINGS_DIR: path.join(profile, "managed"),
        LLM_PROVIDER: "custom", CUSTOM_API_KEY: "controlled-loopback-key", CUSTOM_BASE_URL: providerUrl, CUSTOM_MODEL: model, CUSTOM_WIRE_API: "chat",
        CUSTOM_REASONING_EFFORT: "", CUSTOM_SMALL_FAST_MODEL: "", OPENAI_API_KEY: "", OPENAI_BASE_URL: "", OPENAI_MODEL: "",
        ANTHROPIC_API_KEY: "", ANTHROPIC_BASE_URL: "", ANTHROPIC_MODEL: "" } });
    onCleanup(async () => {
      const launched = await launching.catch(() => undefined);
      if (!launched) return; // Launch errors are reported by the test itself.
      desktop = launched.process();
      await closeDesktop(launched, desktop);
    });
    const app = await launching;
    if (process.platform === "darwin") {
      expect(await app.evaluate(({ app }) => ({
        testKeychain: app.commandLine.hasSwitch("use-mock-keychain"),
        requested: app.commandLine.getSwitchValue("user-data-dir"),
      }))).toEqual({ testKeychain: true, requested: profile });
    }
    app.process().stdout?.on("data", chunk => desktopOutput.push(String(chunk)));
    app.process().stderr?.on("data", chunk => desktopOutput.push(String(chunk)));
    const page = await app.firstWindow(); page.on("pageerror", error => pageErrors.push(error.message));
    page.on("console", message => { if (["warning", "error"].includes(message.type())) rendererWarnings.push(message.text()); });
    const cdp = await page.context().newCDPSession(page); await cdp.send("Network.enable");
    cdp.on("Network.webSocketFrameReceived", ({ response }) => { if (response.opcode === 1) wire.push(JSON.parse(response.payloadData)); });
    cdp.on("Network.webSocketFrameSent", ({ response }) => { if (response.opcode === 1) wire.push({ outbound: true, ...JSON.parse(response.payloadData) }); });
    await expect.poll(() => page.evaluate(() => Boolean((window as any).__zustandStore?.getState().isConnected)), { timeout: 60_000 }).toBe(true);
    expect(page.url()).toBe(pathToFileURL(frontendFile()).href);
    const fresh = async () => {
      const previous = await page.evaluate(() => (window as any).__zustandStore.getState().conversationId);
      await page.evaluate(root => (window as any).__zustandStore.getState().createConversation({ bindWorkspace: true, workspaceRoot: root, appMode: "cowork" }), workspace);
      await expect.poll(() => page.evaluate(() => (window as any).__zustandStore.getState().conversationId)).not.toBe(previous);
      expect(await page.evaluate(() => (window as any).__zustandStore.getState().setAgentMode("plan"))).toBe(true);
    };
    const send = async (message: string) => {
      const previousRequests = provider.requests.length;
      const composer = page.locator(".composer-input-region").getByRole("textbox", { name: "消息输入", exact: true }); await composer.fill(message); await composer.press("Enter");
      if (!message.startsWith("/")) await expect.poll(() => provider.requests.slice(previousRequests).some(request => request.route !== "auxiliary"), { timeout: 30_000 }).toBe(true);
    };
    if (process.env.MINICODE_CONTROL_E2E_START_AT !== "context") {
    await fresh(); await send("HARNESS_CANONICAL_INPUT: Ask the exact structured questions.");
    await expect(page.getByText(questionArgs.questions[0].question, { exact: true }).first()).toBeVisible();
    await expect(page.locator(".composer-input-region")).toBeHidden();
    expect(await page.locator('.inline-request-input').evaluate(element => ({ radius: getComputedStyle(element).borderRadius, outline: getComputedStyle(element).outlineStyle })))
      .toEqual({ radius: "24px", outline: "none" });
    await page.evaluate(() => (window as any).__zustandStore.getState().setDraft("UNSENT_CONTROL_DRAFT"));
    await capture(app, page, "01-canonical-question-one.png");
    await page.getByRole("radio", { name: /Parser/ }).click();
    await expect(page.getByText(questionArgs.questions[1].question, { exact: true }).first()).toBeVisible();
    await page.getByRole("textbox", { name: "回答当前问题" }).fill("Literal custom evidence 原文");
    await capture(app, page, "02-canonical-question-two-custom.png");
    await page.getByRole("textbox", { name: "回答当前问题" }).press("Enter");
    await expect(page.getByText("HARNESS_INPUT_COMPLETE", { exact: true })).toBeVisible();
    expect(await page.evaluate(() => (window as any).__zustandStore.getState().draft)).toBe("UNSENT_CONTROL_DRAFT");
    const inputReceipt = provider.requests.find(request => request.route === "input" && request.index === 1)!;
    const result = inputReceipt.messages.findLast((item: Fact) => item.role === "tool" && item.name === "request_user_input");
    expect(JSON.parse(text(result))).toEqual({ answers: { area: { answers: ["Parser"] }, detail: { answers: ["Literal custom evidence 原文"] } } });
    const controlResponse = wire.find(event => event.type === "command.result" && event.command === "control_response");
    expect(controlResponse).toBeTruthy();
    checks.push({ scenario: "canonical questions actual provider schema, structured answers, WS admission and draft restore", passed: true });
    await capture(app, page, "03-canonical-completed-draft-restored.png");

    await fresh(); await send("HARNESS_CANCEL_INPUT: Ask then await cancellation.");
    await expect(page.getByText(questionArgs.questions[0].question, { exact: true }).first()).toBeVisible();
    await page.locator(".inline-request-input").press("Escape");
    await expect.poll(() => page.evaluate(() => (window as any).__zustandStore.getState().isStreaming)).toBe(false);
    expect(provider.requests.filter(request => request.route === "cancel")).toHaveLength(1);
    await expect(page.getByText("HARNESS_CANCEL_MUST_NOT_CONTINUE", { exact: true })).toHaveCount(0);
    checks.push({ scenario: "Escape cancels the actual turn without continuing the model", passed: true });
    await capture(app, page, "04-canonical-cancelled-turn.png");

    await fresh(); await send("HARNESS_PLAN: Return the complete proposed plan.");
    await expect(page.getByText("实施此计划？", { exact: true })).toBeVisible();
    await expect(page.locator(".composer-input-region")).toBeHidden();
    await page.evaluate(() => (window as any).__zustandStore.getState().setDraft("UNSENT_PLAN_DRAFT"));
    await expect(page.locator(".inline-request-other")).toHaveAttribute("placeholder", "不，告诉 Codex 该如何调整");
    const parent = await page.evaluate(() => (window as any).__zustandStore.getState().conversationId);
    await capture(app, page, "05-plan-bottom-request.png");
    await page.getByRole("radio", { name: "是，实施此计划", exact: true }).click();
    await expect.poll(() => wire.some(frame => frame.type === "item.completed" && frame.conversation_id === parent
      && frame.item?.type === "agent_message" && frame.item?.text?.startsWith("HARNESS_PLAN_IMPLEMENTED")), { timeout: 30_000 }).toBe(true);
    await expect(page.getByText("HARNESS_PLAN_IMPLEMENTED", { exact: true })).toBeVisible();
    await expect(page.locator(".message-list-content").getByText("是的，执行此计划", { exact: true }).first()).toBeVisible();
    const implementation = provider.requests.find(request => request.route === "implement")!;
    const implementationUser = implementation.messages.filter((item: Fact) => item.role === "user").map(text).at(-1);
    const implementationContent = "PLEASE IMPLEMENT THIS PLAN:\nHARNESS_PLAN_BODY\n- Read a real file.\n- Retain actual results.";
    const implementationMessages = wire.filter(event => event.outbound && event.type === "user_message" && event.content?.startsWith("PLEASE IMPLEMENT THIS PLAN:"));
    expect(implementationMessages).toHaveLength(1);
    expect(implementationMessages[0].content).toBe(implementationContent);
    expect(implementationMessages[0].quoted_message).toBeNull();
    // The harness's separate environment reminder is retained in the provider
    // evidence; test the actual submitted plan content rather than its envelope.
    expect(implementationUser.endsWith(implementationContent)).toBe(true);
    expect(implementationUser.split("HARNESS_PLAN_BODY")).toHaveLength(2);
    expect(await page.evaluate(() => (window as any).__zustandStore.getState().draft)).toBe("UNSENT_PLAN_DRAFT");
    await expect.poll(() => page.evaluate(() => (window as any).__zustandStore.getState().agentMode)).toBe("build");
    checks.push({ scenario: "Plan bottom surface submits the source prefix and plan once with actual default-mode admission", passed: true });
    await capture(app, page, "06-plan-implemented-draft-restored.png");

    const answer = page.locator('.assistant-cell-wrap').filter({ has: page.getByText("HARNESS_PLAN_IMPLEMENTED", { exact: true }) });
    await expect(answer.locator('.assistant-cell-action-buttons button')).toHaveCount(2);
    await expect(answer.getByRole("button", { name: "引用回复" })).toHaveCount(0);
    await expect(answer.getByRole("button", { name: "重新生成" })).toHaveCount(0);
    // Intercept the OS clipboard destination; preserve the user's clipboard.
    // Real production Markdown DOM, serializer, MIME Blobs and button await
    // remain in the chain, while no hidden QA window requires OS focus.
    await page.evaluate(() => {
      (window as any).__qaClipboardDescriptor = Object.getOwnPropertyDescriptor(navigator, "clipboard");
      (window as any).__qaClipboard = [];
      Object.defineProperty(navigator, "clipboard", { configurable: true, value: {
        write: async (items: ClipboardItem[]) => {
          for (const item of items) {
            const contents: Record<string, string> = {};
            for (const type of item.types) contents[type] = await (await item.getType(type)).text();
            (window as any).__qaClipboard.push(contents);
          }
        },
        writeText: async (value: string) => (window as any).__qaClipboard.push({ "text/plain": value }),
      } });
    });
    await answer.locator(".assistant-cell-actions").hover();
    await answer.getByRole("button", { name: "复制回复" }).click();
    await expect(answer.getByRole("button", { name: "已复制" })).toBeVisible();
    const clipboard = await page.evaluate(() => (window as any).__qaClipboard);
    expect(clipboard).toHaveLength(1);
    expect(clipboard[0]["text/plain"]).toContain("Semantic reply with documentation.");
    expect(clipboard[0]["text/plain"]).toContain("const value = 1;\nconsole.log(value);");
    expect(clipboard[0]["text/plain"]).toContain("Name\tValue\nOne\tTwo");
    expect(clipboard[0]["text/html"]).toContain("<strong>Semantic reply</strong>");
    // 49173 oSqm.W retains attribute-free syntax spans when highlighting has resolved.
    // Both loading states must preserve the identical semantic code block and raw newlines.
    expect(clipboard[0]["text/html"].replaceAll(/<\/?span>/g, "")).toContain('<pre dir="ltr"><code>const value = 1;\nconsole.log(value);</code></pre>');
    expect(clipboard[0]["text/html"]).not.toMatch(/class=|style=|<button|line-number/);
    await page.locator('.mc-header-thread-title[aria-haspopup="menu"], button[aria-label="聊天操作"][aria-haspopup="menu"]').click();
    await page.getByRole("menuitem", { name: "复制", exact: true }).hover();
    await capture(app, page, "12-source-copy-submenu.png");
    await page.getByRole("menuitem", { name: "复制深度链接", exact: true }).click();
    await expect.poll(() => page.evaluate(() => (window as any).__qaClipboard.at(-1)?.["text/plain"]))
      .toBe(`minicode://conversation?conversation_id=${encodeURIComponent(parent)}`);
    await page.locator('.mc-header-thread-title[aria-haspopup="menu"], button[aria-label="聊天操作"][aria-haspopup="menu"]').click();
    await page.getByRole("menuitem", { name: "复制", exact: true }).hover();
    await page.getByRole("menuitem", { name: "复制为 Markdown", exact: true }).click();
    await expect.poll(() => page.evaluate(() => (window as any).__qaClipboard.at(-1)?.["text/plain"] || "")).toContain("HARNESS_PLAN_IMPLEMENTED");
    const copiedThread = await page.evaluate(() => (window as any).__qaClipboard.at(-1)["text/plain"]);
    expect(copiedThread).toContain("HARNESS_PLAN_BODY");
    expect(copiedThread.startsWith("# ")).toBe(true);
    expect(copiedThread).toMatch(/^> HARNESS_PLAN:/m);
    checks.push({ scenario: "actual Source Copy submenu, valid MiniCode deep-link producer and complete parent Markdown through history read and clipboard destination", passed: true });
    const allClipboard = await page.evaluate(() => (window as any).__qaClipboard);
    await writeEvidence("reply-clipboard-destination.json", JSON.stringify(allClipboard, null, 2));
    await page.evaluate(() => {
      const descriptor = (window as any).__qaClipboardDescriptor;
      if (descriptor) Object.defineProperty(navigator, "clipboard", descriptor);
      else delete (navigator as any).clipboard;
    });
    checks.push({ scenario: "real rich reply Copy serializes visible prose, code and table into plain/HTML MIME Blobs and success Check; OS destination intercepted", passed: true });
    // The destination alone is intercepted; actual menu, preload, native
    // installed discovery, IPC and preference persistence stay in the chain.
    await app.evaluate(({ shell }) => {
      (globalThis as any).__offscreenQa = { externalCalls: [] };
      shell.openPath = async (file: string) => { (globalThis as any).__offscreenQa.externalCalls.push({ action: "openPath", file }); return ""; };
      shell.showItemInFolder = (file: string) => { (globalThis as any).__offscreenQa.externalCalls.push({ action: "showItemInFolder", file }); };
    });
    await page.locator('.mc-header-thread-title[aria-haspopup="menu"], button[aria-label="聊天操作"][aria-haspopup="menu"]').click();
    const openIn = page.getByRole("menuitem", { name: "打开方式", exact: true });
    await openIn.hover();
    const fileManagerLabel = process.platform === "darwin" ? "Finder" : "File Explorer";
    await expect(page.getByRole("menuitem", { name: fileManagerLabel, exact: true })).toBeVisible();
    await expect(page.getByRole("menuitem", { name: "VS Code", exact: true })).toHaveCount(0);
    await expect(page.getByRole("menuitem", { name: "Cursor", exact: true })).toHaveCount(0);
    await capture(app, page, "07-source-open-in-workspace-menu.png");
    await page.getByRole("menuitem", { name: fileManagerLabel, exact: true }).click();
    await expect.poll(() => app!.evaluate(() => (globalThis as any).__offscreenQa.externalCalls.map((call: Fact) => call.action === "spawn"
      ? { ...call, args: [call.args[0], call.args[1].toLowerCase()] }
      : { ...call, file: call.file.toLowerCase() })))
      .toEqual(process.platform === "darwin"
        ? [{ action: "spawn", command: "/usr/bin/open", args: ["-R", workspace.toLowerCase()] }]
        : [{ action: "openPath", file: workspace.toLowerCase() }]);
    const preferences = await page.evaluate(() => (window as any).__MINICODE_RUNTIME__.desktop.preferences.get());
    expect(preferences.fileOpenTarget).toBe("fileManager");
    expect(Object.entries(preferences.fileOpenTargetPerPath).find(([key]) => key.replaceAll("\\", "/").toLowerCase() === workspace.replaceAll("\\", "/").toLowerCase())?.[1]).toBe("fileManager");
    checks.push({ scenario: "real installed Open in submenu, Work filtering and global/per-path IPC preference persistence; external OS launch intercepted", passed: true });

    await answer.locator(".assistant-cell-actions").hover();
    const replyMenu = answer.getByRole("button", { name: "更多操作", exact: true });
    await replyMenu.click();
    await expect(replyMenu).toHaveAttribute("aria-expanded", "true");
    const forkAction = page.getByRole("menuitem", { name: "在新聊天中创建分支", exact: true });
    await expect(forkAction).toHaveText("分支到新聊天");
    await forkAction.click();
    const forkDialog = page.getByRole("dialog", { name: "从此处创建聊天分支" });
    const sameWorkspace = forkDialog.getByRole("button", { name: /使用此工作空间.*两个聊天共用同一组文件/ });
    await expect(sameWorkspace).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(forkDialog.getByRole("button", { name: /创建新工作树/ })).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(forkDialog).toBeHidden();
    expect(wire.some(frame => frame.type === "context.fork")).toBe(false);
    expect(await page.evaluate(() => (window as any).__zustandStore.getState().conversationId)).toBe(parent);
    await answer.locator(".assistant-cell-actions").hover();
    await replyMenu.click();
    await forkAction.click();
    await expect(sameWorkspace).toBeFocused();
    await capture(app, page, "08a-fork-options.png");
    await sameWorkspace.click();
    await expect.poll(() => page.evaluate(() => (window as any).__zustandStore.getState().conversationId)).not.toBe(parent);
    await expect.poll(() => wire.some(event => event.type === "command.result" && event.command === "context.fork" && event.level === "success"
      && event.conversation_id === parent && event.data?.parent_conversation_id === parent)).toBe(true);
    expect(await page.evaluate(owner => (window as any).__zustandStore.getState().conversationWorkbenchStates[owner]?.draft, parent)).toBe("UNSENT_PLAN_DRAFT");
    await expect(page.getByText("HARNESS_PLAN_IMPLEMENTED", { exact: true })).toBeVisible();
    await expect(page.locator(".message-list-content")).not.toContainText(/已创建并切换到上下文分支|估算.*tokens/);
    checks.push({ scenario: "actual context fork receipt, activated child history and hidden parent draft retained", passed: true });
    await capture(app, page, "08-source-fork-completed-parent-draft-retained.png");

    // A side conversation really forks context. Its new input owns its answer;
    // inherited parent requests remain reference history in the provider.
    const mainOwner = await page.evaluate(() => (window as any).__zustandStore.getState().conversationId);
    await page.locator('.mc-header-thread-title[aria-haspopup="menu"], button[aria-label="聊天操作"][aria-haspopup="menu"]').click();
    await page.getByRole("menuitem", { name: "打开侧边聊天", exact: true }).click();
    const sideOwner = await page.evaluate(() => (window as any).__zustandStore.getState().activeSideChatId);
    await expect.poll(() => wire.some(frame => frame.type === "command.result" && frame.command === "conversation.create"
      && frame.level === "success" && frame.data?.conversation_id === sideOwner && frame.data?.source_conversation_id === mainOwner)).toBe(true);
    const sideInput = page.locator(".side-chat-panel").getByRole("textbox", { name: "侧边对话消息", exact: true }).first();
    await expect(sideInput).toBeEnabled(); await sideInput.fill("HARNESS_SIDE_CHAT: inspect the inherited context without continuing its old task.");
    await sideInput.press("Enter");
    await expect.poll(() => provider.requests.some(request => request.route === "side"), { timeout: 30_000 }).toBe(true);
    await expect(page.locator(".side-chat-panel").getByText("HARNESS_SIDE_CHAT_COMPLETE", { exact: true })).toBeVisible();
    expect(await page.evaluate(() => (window as any).__zustandStore.getState().conversationId)).toBe(mainOwner);
    const sideRequest = provider.requests.find(request => request.route === "side")!;
    expect(sideRequest.messages.some((message: Fact) => text(message).includes("HARNESS_PLAN_IMPLEMENTED"))).toBe(true);
    // This test uses the existing Chat adapter, whose request serializer joins
    // the leading developer blocks into one system instruction prefix.
    // The core pre-adapter developer role is separately verified by the WS/loop tests.
    expect(sideRequest.messages.filter((message: Fact) => ["developer", "system"].includes(message.role) && text(message).includes("You are in a side conversation, not the main thread."))).toHaveLength(1);
    checks.push({ scenario: "actual new side chat source fork, full inherited provider context, Source developer boundary and side-only reply; foreground owner retained", passed: true });
    await capture(app, page, "09-source-side-chat-context-boundary.png");
    }

    await fresh();
    const windowOwner = await page.evaluate(() => (window as any).__zustandStore.getState().conversationId);
    expect(await page.evaluate(() => (window as any).__zustandStore.getState().setAgentMode("build"))).toBe(true);
    await send("HARNESS_CONTEXT_RESET: read the real file and context budget, then start a new context window.");
    await expect.poll(() => wire.some(frame => frame.type === "item.completed" && frame.conversation_id === windowOwner
      && frame.item?.type === "agent_message" && frame.item?.text === "HARNESS_CONTEXT_WINDOW_COMPLETE"), { timeout: 30_000 }).toBe(true);
    await expect(page.getByText("HARNESS_CONTEXT_WINDOW_COMPLETE", { exact: true })).toBeVisible();
    const inspection = provider.requests.find(request => request.route === "context" && request.index === 0);
    expect(inspection?.tools).toContain("exec");
    const resetItem = wire.find(frame => frame.conversation_id === windowOwner && frame.type === "item.completed" && frame.item?.type === "context_compaction");
    expect(resetItem).toBeTruthy(); expect(resetItem?.item.source).toBe("auto");
    const fileRead = wire.find(frame => frame.type === "tool_call" && frame.conversation_id === windowOwner && frame.name === "exec_command");
    expect(fileRead?.args?.cmd).toContain("context-fact.txt");
    const inspected = provider.requests.find(request => request.route === "context" && request.index === 1);
    expect(inspected?.messages.some((message: Fact) => message.role === "tool" && text(message).includes("WINDOW_FILE_FACT"))).toBe(true);
    const remainingCall = wire.find(frame => frame.type === "tool_call" && frame.conversation_id === windowOwner && frame.name === "get_context_remaining");
    expect(remainingCall).toBeTruthy();
    expect(wire.some(frame => frame.type === "tool_result" && frame.conversation_id === windowOwner && frame.id === remainingCall?.id
      && frame.visibility === "debug" && frame.summary?.includes("tokens left"))).toBe(true);
    const resumedPrompt = provider.requests.find(request => request.route === "context-followup")!;
    expect(resumedPrompt.messages.filter((message: Fact) => message.role === "user").some((message: Fact) => text(message).includes("HARNESS_CONTEXT_RESET"))).toBe(false);
    expect(wire.some(frame => frame.type === "command.error" && frame.conversation_id === windowOwner)).toBe(false);
    const windowTurn = page.locator(".chat-turn").filter({ has: page.getByText("HARNESS_CONTEXT_WINDOW_COMPLETE", { exact: true }) });
    await windowTurn.locator(".agent-loop-process-summary").first().click();
    await expect(windowTurn.getByText("已优化对话", { exact: true })).toBeVisible();
    expect(await windowTurn.locator(".chat-turn-process-stack").innerText()).not.toMatch(/new_context|get_context_remaining|You have .*tokens left/);
    checks.push({ scenario: "feature-gated context tools through real VM/file/loop/WS; no-summary archived rollover, Source-visible lifecycle and internal tool receipts retained", passed: true });
    await capture(app, page, "10-source-context-window-completed.png");

    await send("/compact");
    await expect.poll(() => wire.some(frame => frame.type === "item.completed" && frame.conversation_id === windowOwner
      && frame.item?.type === "context_compaction" && frame.item?.source === "manual")).toBe(true);
    await expect(page.getByText("上下文已压缩", { exact: true }).last()).toBeVisible();
    expect(wire.filter(frame => frame.type === "item.started" && frame.item?.type === "context_compaction" && frame.item?.source === "manual")
      .every(frame => !frame.message_id)).toBe(true);
    checks.push({ scenario: "manual compact with empty Source window summary, real independent operation item and persisted semantic completion without fake assistant", passed: true });
    await capture(app, page, "11-source-manual-context-window-completed.png");

    await page.evaluate(() => (window as any).__zustandStore.getState().setDraft("UNSENT_ARCHIVE_DRAFT"));
    await page.locator('.mc-header-thread-title[aria-haspopup="menu"], button[aria-label="聊天操作"][aria-haspopup="menu"]').click();
    await page.getByRole("menuitem", { name: "归档", exact: true }).click();
    await expect.poll(() => page.evaluate(() => (window as any).__zustandStore.getState().conversationId)).toBeNull();
    await expect.poll(() => wire.some(frame => frame.type === "conversation.switched" && frame.archive_navigation === "home"
      && frame.conversation_id === null && frame.conversation === null && frame.session?.active_conversation_id === null)).toBe(true);
    expect(await page.evaluate(() => (window as any).__zustandStore.getState().appMode)).toBe("cowork");
    expect(await page.evaluate(owner => (window as any).__zustandStore.getState().conversationWorkbenchStates[owner]?.draft, windowOwner)).toBe("UNSENT_ARCHIVE_DRAFT");
    checks.push({ scenario: "real Header Archive canonical Home switch, frontend/backend empty owner and mode agree, archived draft retained", passed: true });
    await capture(app, page, "13-source-archive-home-draft-retained.png");
    if (process.platform === "darwin") {
      // A disposable checkout and a real, non-empty thread exercise the native
      // Git fork submenu, app-server branch creation and worktree preflight.
      const git = (...args: string[]) => execFileSync("git", ["-C", workspace, ...args],
        { windowsHide: true, env: environment, encoding: "utf8" });
      git("add", "--", "context-fact.txt");
      git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid",
        "-c", "commit.gpgSign=false", "commit", "-m", "Initial");
      await fresh();
      expect(await page.evaluate(() => (window as any).__zustandStore.getState().setAgentMode("build"))).toBe(true);
      await send("HARNESS_SIDEBAR_FORK: Respond with a short acknowledgement.");
      await expect(page.getByText("HARNESS_SIDEBAR_FORK_READY", { exact: true }).first()).toBeVisible();
      await expect.poll(() => page.evaluate(() => (window as any).__zustandStore.getState().isStreaming)).toBe(false);
      const row = page.locator("[data-session-row][data-active=true]");
      await expect(row).toHaveCount(1);
      const modal = page.getByTestId("thread-handoff-modal");
      const forkToWorktree = async () => {
        const sourceId = await row.getAttribute("data-session-thread-id");
        expect(sourceId).toBeTruthy();
        const start = wire.length;
        const nativeMenu = await installNativeContextMenuProbe(app);
        try {
          await row.locator(":scope > button").click({ button: "right" });
          const menu = await nativeMenu.waitForMenu();
          const choices = menu.items.find(item => item.label === "分叉")?.submenu;
          expect(choices?.map(item => item.label)).toEqual(["创建聊天分支", "在新工作树中创建聊天分支"]);
          await nativeMenu.choose(["分叉", "在新工作树中创建聊天分支"]);
        } finally {
          await nativeMenu.dispose();
        }
        await expect(modal).toBeVisible({ timeout: 10_000 });
        const branchId = await page.evaluate(() => (window as any).__zustandStore.getState().conversationId);
        expect(branchId).toBeTruthy();
        expect(branchId).not.toBe(sourceId);
        const events = wire.slice(start);
        expect(events.find(event => event.type === "context.fork")).toMatchObject({ conversation_id: sourceId });
        expect(events.find(event => event.command === "context.fork")?.data)
          .toMatchObject({ branch_created: true, branch_conversation_id: branchId });
        expect(events.filter(event => event.type === "conversation.worktree.handoff.preflight"))
          .toContainEqual(expect.objectContaining({ conversation_id: branchId, target: "worktree" }));
        return { start, branchId };
      };
      const { start, branchId } = await forkToWorktree();
      await capture(app, page, "14-sidebar-git-fork-preflight.png");
      await modal.getByRole("button", { name: "取消", exact: true }).click();
      await expect(modal).toBeHidden();
      await expect(row).toHaveAttribute("data-session-thread-id", branchId);
      expect(wire.slice(start).some(event => event.type === "conversation.worktree.handoff.execute")).toBe(false);
      expect(git("worktree", "list", "--porcelain").split("\n").filter(line => line.startsWith("worktree "))).toHaveLength(1);
      checks.push({ scenario: "sidebar Git fork and cancel handoff, branch remains active and only one worktree exists", passed: true });

      const retry = await forkToWorktree();
      await modal.getByRole("button", { name: "移动任务", exact: true }).click();
      await expect.poll(() => wire.slice(retry.start).some(event => event.command === "conversation.worktree.handoff.execute"),
        { timeout: 20_000 }).toBe(true);
      const completed = wire.slice(retry.start).find(event => event.command === "conversation.worktree.handoff.execute");
      expect(completed?.data).toMatchObject({ completed: true, git_isolated: true, projection_errors: [] });
      expect(wire.slice(retry.start).filter(event => event.type === "conversation.worktree.handoff.execute"))
        .toEqual([expect.objectContaining({ conversation_id: retry.branchId, target: "worktree" })]);
      const checkout = await realpath(completed?.data.worktree_path);
      expect(checkout.startsWith(profile + path.sep)).toBe(true);
      const worktrees = git("worktree", "list", "--porcelain").split("\n").filter(line => line.startsWith("worktree "));
      expect(worktrees).toEqual(["worktree " + workspace, "worktree " + checkout]);
      await expect(modal).toBeHidden();
      await expect(row).toHaveAttribute("data-session-thread-id", retry.branchId);
      const linkedMenu = await installNativeContextMenuProbe(app);
      try {
        await row.locator(":scope > button").click({ button: "right" });
        const linked = (await linkedMenu.waitForMenu()).items.find(item => item.label === "分叉")?.submenu;
        expect(linked?.map(item => item.label)).toEqual(["在同一工作树中创建聊天分支", "在新工作树中创建聊天分支"]);
        await linkedMenu.dismiss();
      } finally {
        await linkedMenu.dispose();
      }
      await expect(page.locator("[data-worktree-restore-banner]")).toHaveCount(0);
      await send("HARNESS_LINKED_CHAT: Verify the moved chat accepts a new turn.");
      await expect(page.getByText("HARNESS_LINKED_CHAT_READY", { exact: true }).first()).toBeVisible();
      await expect.poll(() => page.evaluate(() => (window as any).__zustandStore.getState().isStreaming)).toBe(false);
      expect(await page.evaluate(() => (window as any).__zustandStore.getState().conversationId)).toBe(retry.branchId);
      expect(wire.slice(retry.start).some(frame => frame.conversation_id === retry.branchId && frame.type === "item.completed"
        && frame.item?.type === "agent_message" && frame.item?.text === "HARNESS_LINKED_CHAT_READY")).toBe(true);
      await capture(app, page, "15-sidebar-git-fork-linked.png");
      checks.push({ scenario: "sidebar Git fork, execute one handoff and reopen the linked checkout menu", passed: true });
    }
    expect(pageErrors).toEqual([]);
    const native = await app.evaluate(({ BrowserWindow }) => ({ visible: BrowserWindow.getAllWindows().map(window => window.isVisible()), qa: (globalThis as any).__offscreenQa }));
    expect(native.visible).toEqual([false]);
    await writeEvidence("verdict.json", JSON.stringify({ passed: true, controlledModelOnly: true, profile, workspace, checks, pageErrors, native }, null, 2));
  },
);
