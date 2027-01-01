/** Only the loopback model is deterministic. VM, nested IO, WebSocket,
 * Markdown, workspace HTTP, IPC and WebContentsView use production code. */
import { _electron as electron, expect, test, type ElectronApplication, type Locator, type Page, type Request } from "@playwright/test";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { createServer as createPortServer } from "node:net";
import { createRequire } from "node:module";
import { mkdir, mkdtemp, readFile, realpath, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { cancelledLocalRestores, isolatedElectronArgs, electronFrontendEnv, frontendFile, hostShellCommand, pythonExecutable } from "./fixtures/electron";

type Fact = Record<string, any>;
type WireMessage = { role: string; content: string | Array<{ text?: string }> };
type ProviderRequest = { model: string; messages: WireMessage[]; tools?: Array<{ function: { name: string } }> };
const repoRoot = path.resolve(import.meta.dirname, "../../..");
const desktopRoot = path.join(repoRoot, "desktop");
const electronExecutable = createRequire(path.join(desktopRoot, "package.json"))("electron") as string;
const evidenceRoot = path.resolve(process.env.MINICODE_HTML_LINK_E2E_EVIDENCE_ROOT
  || path.join(repoRoot, "artifacts", "html-file-link-e2e"));
const fixtureModel = "minicode-html-file-link-loopback";
const linkLabel = "苍狼逐北 · 动态战场 HTML";
const locatedLabel = "定位到第 6 行";
const anchorLabel = "HTML 页内位置";
const rangeLabel = "第 6 行局部范围";
const documentMarker = "PROJECTION_HTML_DOCUMENT";
const finalMarker = "HTML_FILE_LINK_COMPLETE";
const cuaFinalMarker = "CUA_BROWSER_TASK_COMPLETE";
const cuaScreenshotMarker = "CUA_BROWSER_SCREENSHOT_COMPLETE";
const cuaTitles = ["读取实际浏览器状态", "检查 HTML 页面与鼠标操作", "检查网页脚本"];
const nativeHold = process.env.MINICODE_HTML_LINK_NATIVE_HOLD === "1";
const html = [
  "<!doctype html>",
  '<html lang="zh-CN">',
  `<head><meta charset="utf-8"><title>${linkLabel}</title></head>`,
  "<body>",
  "<main>",
  `<h1 id="real-html-marker">${documentMarker}</h1>`,
  "<p>这份 HTML 来自生产 VM 的真实 apply_patch 与 exec_command。</p>",
  '<button id="real-cua-button" onclick="document.querySelector(\'#real-cua-result\').textContent=\'CUA_BROWSER_CLICKED\'">点按验证</button>',
  '<input id="real-cua-input" aria-label="浏览器输入验证">',
  '<p id="real-cua-result">等待真实点按</p>',
  "</main>",
  "</body>",
  "</html>",
  "",
].join("\n");

function messageText(message: WireMessage): string {
  return typeof message.content === "string" ? message.content : message.content.map(part => part.text || "").join("\n");
}

function nativeCodeReport(text: string): Fact | undefined {
  const header = /^(?:Script running with cell ID ([^\n]+)|Script (completed|failed|terminated))\nWall time [^\n]+\nOutput:\n/.exec(text);
  if (!header) return undefined;
  return { status: header[1] ? "running" : header[2], cellId: header[1], output: text.slice(header[0].length) };
}

class HtmlLinkProvider {
  readonly requests: Fact[] = [];
  readonly failures: Fact[] = [];
  readonly code: string;
  readonly patch: string;
  readonly readCommand: string;
  readonly markdown: string;
  readonly cuaCode: string;
  readonly syntaxCode = "var broken = '\n';";
  stage = 0;
  cuaStage = 0;
  constructor(readonly filename: string) {
    const local = path.basename(filename);
    this.patch = ["*** Begin Patch", `*** Add File: ${local}`,
      ...html.trimEnd().split("\n").map(line => "+" + line), "*** End Patch"].join("\n");
    this.readCommand = hostShellCommand(`[Console]::Write((Get-Content -Raw -Encoding UTF8 -LiteralPath ${local}))`, `cat ${local}`);
    this.code = [
      `text(await tools.apply_patch(${JSON.stringify(this.patch)}));`,
      `text(await tools.exec_command(${JSON.stringify({ cmd: this.readCommand, login: false })}));`,
    ].join("\n");
    this.markdown = `Verified deliverable: [${linkLabel}](<${filename}>)\n\n`
      + `定位查看：[${locatedLabel}](<${filename}:6:1>)\n\n`
      + `页内位置：[${anchorLabel}](<${filename}#real-html-marker>)\n\n`
      + `范围查看：[${rangeLabel}](<${filename}#L6C5-L6C22>)\n\n${finalMarker}`;
    this.cuaCode = [
      "var tabs = await browser.listTabs();",
      `var actual = tabs.targets.find(item => item.url.split('#')[0] === ${JSON.stringify(pathToFileURL(filename).href)});`,
      "if (!actual) throw new Error('The real HTML browser target is missing');",
      // getTab observes the page immediately. File URLs are private until the
      // original tab navigates through the workspace preview service.
      "var tab = await browser.tabs.get(actual.id);",
      `var navigation = await tab.navigate({url:${JSON.stringify(path.basename(filename))}});`,
      "if (!navigation.ok) throw new Error('The original workspace HTML navigation failed');",
      "var ownedTarget = await tab.getUrl();",
      "if (!ownedTarget.ok || ownedTarget.target.id !== actual.id || !/^http:\\/\\/(?:127\\.0\\.0\\.1|localhost):\\d+\\//.test(ownedTarget.target.url)) throw new Error('The original tab did not reach its real owned workspace preview');",
      "var pageState = await tab.getState({emit:false});",
      "if (!pageState.ok) throw new Error('No original workspace page state');",
      "var pageImage = await tab.screenshot();",
      "if (!pageImage.ok || pageImage.mimeType !== 'image/png' || pageImage.width <= 1 || pageImage.height <= 1) throw new Error('No actual page screenshot');",
      "var clickResult = await tab.click({selector:'#real-cua-button'});",
      "if (!clickResult.ok) throw new Error('The real page click failed');",
      "var typeResult = await tab.type({selector:'#real-cua-input',text:'CUA_BROWSER_TYPED',clear:true});",
      "if (!typeResult.ok) throw new Error('The real page input failed');",
      "var inputState = await tab.evaluate({expression:\"document.querySelector('#real-cua-input').value\"});",
      "if (!inputState.ok || inputState.value !== 'CUA_BROWSER_TYPED') throw new Error('The actual browser input value was not retained');",
      "var pageText = await tab.getText({max_chars:20000});",
      "if (!JSON.stringify(pageText).includes('CUA_BROWSER_CLICKED')) throw new Error('The real page click did not complete');",
      `nodeRepl.write(${JSON.stringify(cuaScreenshotMarker)} + ' ' + JSON.stringify({targetId:actual.id,ownedOrigin:ownedTarget.target.url.split('/').slice(0,3).join('/'),width:pageImage.width,height:pageImage.height}));`,
    ].join("\n");
  }
  readonly server = createServer(async (request, response) => {
    if (request.method === "GET") {
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify({ object: "list", data: [{ id: fixtureModel, object: "model", owned_by: "controlled-test" }] }));
      return;
    }
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as ProviderRequest;
    const tools = body.tools?.map(tool => tool.function.name) || [];
    const task = body.messages.findLast(message => message.role === "user"
      && /HTML_FILE_LINK_TASK|CUA_BROWSER_TASK/.test(messageText(message)));
    const main = tools.length > 0 && Boolean(task);
    const cua = main && messageText(task!).includes("CUA_BROWSER_TASK");
    const toolMessage = body.messages.findLast(message => message.role === "tool");
    const toolText = toolMessage ? messageText(toolMessage) : "";
    const report = nativeCodeReport(toolText);
    const index = this.requests.length;
    this.requests.push({ at: Date.now(), main, phase: cua ? "cua" : "html", stage: cua ? this.cuaStage : this.stage,
      model: body.model, tools, toolText, report });
    let content = "", failure = "";
    let calls: Fact[] = [];
    const call = (name: string, args: Fact) => {
      if (!tools.includes(name)) { failure = `Production schema ${name} was not exposed`; return; }
      calls = [{ id: `html-link-${index}`, type: "function", function: { name, arguments: JSON.stringify(args) } }];
    };
    if (!main) content = "HTML 文件链接验收";
    else if (["write_file", "read_file", "apply_patch", "exec_command"].some(name => tools.includes(name))) {
      failure = "code_mode_only exposed direct nested IO tools";
    } else if (report?.status === "running") {
      call("wait", { cell_id: report.cellId, yield_time_ms: 10000, max_tokens: 8000 });
    } else if (cua) {
      if (tools.includes("browser_control")) failure = "Default production catalog still exposed duplicate browser_control";
      else if (this.cuaStage === 0) {
        this.cuaStage = 1;
        // Keep the handle in the real REPL. Repeating its API documentation
        // alongside the page screenshot can truncate the final action receipt.
        call("mcp__cua_repl__js", { code: "var browser = await cua.getBrowser({id:'iab'});", title: cuaTitles[0] });
      } else if (this.cuaStage === 1) {
        if (!toolText.includes("MiniCode Embedded Browser API")) failure = "The real CUA inventory did not return its browser documentation";
        else {
          this.cuaStage = 2;
          call("mcp__cua_repl__js", { code: this.cuaCode, title: cuaTitles[1] });
        }
      } else if (this.cuaStage === 2) {
        if (!toolText.includes(cuaScreenshotMarker)) failure = "The production CUA browser invocation did not finish its real screenshot and page actions";
        else {
          this.cuaStage = 3;
          call("mcp__cua_repl__js", { code: this.syntaxCode, title: cuaTitles[2] });
        }
      } else if (!toolText.includes("SyntaxError")) failure = "The real invalid JavaScript did not return its original SyntaxError";
      else content = cuaFinalMarker;
    } else if (this.stage === 0) {
      this.stage = 1;
      call("exec", { code: this.code, yield_time_ms: 10000, max_output_tokens: 8000 });
    } else if (report?.status !== "completed" || !report.output.includes(documentMarker)) {
      failure = "The real completed VM report did not contain the written/read HTML bytes";
    } else content = this.markdown;
    if (failure) {
      this.failures.push({ at: Date.now(), index, message: failure });
      response.writeHead(400, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: { message: failure, type: "html_link_fixture_contract_error" } }));
      return;
    }
    response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
    const stream = (delta: Fact, finishReason: string | null) => response.write(`data: ${JSON.stringify({
      id: `chatcmpl-html-link-${index}`, object: "chat.completion.chunk", created: Math.floor(Date.now() / 1000), model: fixtureModel,
      choices: [{ index: 0, delta, finish_reason: finishReason }],
    })}\n\n`);
    stream({ role: "assistant" }, null);
    if (content) stream({ content }, null);
    if (calls.length) stream({ tool_calls: calls.map((item, toolIndex) => ({ index: toolIndex, ...item })) }, null);
    stream({}, calls.length ? "tool_calls" : "stop");
    response.end("data: [DONE]\n\n");
  });
  async start() {
    await new Promise<void>(resolve => this.server.listen(0, "127.0.0.1", resolve));
    return `http://127.0.0.1:${(this.server.address() as { port: number }).port}/v1`;
  }
  async close() { await new Promise<void>((resolve, reject) => this.server.close(error => error ? reject(error) : resolve())); }
}

async function availablePort() {
  const server = createPortServer();
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  await new Promise<void>(resolve => server.close(() => resolve()));
  return port;
}

async function launch(profile: string, providerUrl: string, cancelLocalRestore = false) {
  const { ELECTRON_RUN_AS_NODE: _nodeMode, ...environment } = process.env;
  const entry = nativeHold ? path.join(desktopRoot, "main.js") : path.join(import.meta.dirname, "fixtures/offscreen-desktop.cjs");
  return electron.launch({ executablePath: electronExecutable, args: isolatedElectronArgs(entry, profile), cwd: desktopRoot,
    env: { ...environment, MINICODE_USER_DATA_DIR: profile, MINICODE_STATE_ROOT: profile,
      MINICODE_E2E_CANCEL_LOCAL_RESTORE: cancelLocalRestore ? "1" : "0",
      MINICODE_PYTHON: pythonExecutable(), MINICODE_BACKEND_PORT: String(await availablePort()),
      ...electronFrontendEnv(), MINICODE_DISABLE_HARDWARE_ACCELERATION: "1",
      MINICODE_CONFIG_DIR: path.join(profile, "config"), MINICODE_SYSTEM_CONFIG_FILE: path.join(profile, "system.toml"),
      MINICODE_REQUIREMENTS_FILE: path.join(profile, "absent-requirements.toml"),
      MINICODE_MANAGED_SETTINGS_DIR: path.join(profile, "managed"), LLM_PROVIDER: "custom", CUSTOM_API_KEY: "controlled-loopback-key",
      CUSTOM_BASE_URL: providerUrl, CUSTOM_MODEL: fixtureModel, CUSTOM_WIRE_API: "chat", CUSTOM_REASONING_EFFORT: "", CUSTOM_SMALL_FAST_MODEL: "",
      CUSTOM_RESPONSES_REASONING_SUMMARY: "off", OPENAI_API_KEY: "", OPENAI_BASE_URL: "", OPENAI_MODEL: "",
      ANTHROPIC_API_KEY: "", ANTHROPIC_BASE_URL: "", ANTHROPIC_MODEL: "" } });
}

async function presentQaWindow(app: ElectronApplication) {
  await app.evaluate(({ BrowserWindow }) => {
    const qa = BrowserWindow.getAllWindows()[0];
    if (qa.isMinimized()) qa.restore();
    qa.showInactive();
  });
}

async function waitForCallDetails(call: Locator) {
  // The disclosure animates its height. Wait for this call's own transition
  // before clicking inside it, independently of unrelated background motion.
  const details = call.locator(".mc-mcp-call-details");
  await expect(details).toBeVisible();
  await expect.poll(() => details.evaluate(element => element.getAnimations().some(animation =>
    animation.pending || animation.playState === "running"))).toBe(false);
}

async function capture(app: ElectronApplication, page: Page, name: string) {
  await presentQaWindow(app);
  await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  // Scroll-linked edge fades never finish when the user stops scrolling.
  // Only wait for finite, time-driven motion before taking a screenshot.
  await expect.poll(() => page.evaluate(() => document.getAnimations().filter(animation =>
    animation.timeline === document.timeline && animation.playState === "running"
    && animation.effect?.getComputedTiming().iterations !== Infinity).length)).toBe(0);
  const png = await app.evaluate(async ({ BrowserWindow }) => (await BrowserWindow.getAllWindows()[0].capturePage()).toPNG().toString("base64"));
  await writeFile(path.join(evidenceRoot, `${name}.png`), Buffer.from(png, "base64"));
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].hide());
}

async function linkAppearance(link: Locator) {
  return link.evaluate(element => {
    const describe = (node: Element) => {
      const style = getComputedStyle(node);
      return { color: style.color, decoration: style.textDecorationLine, family: style.fontFamily,
        size: style.fontSize, weight: style.fontWeight, lineHeight: style.lineHeight,
        outlineStyle: style.outlineStyle, boxShadow: style.boxShadow };
    };
    const css = getComputedStyle(element);
    const root = element as HTMLElement;
    return { tag: root.tagName, role: root.getAttribute("role"), title: root.title,
      hovered: root.matches(":hover"), focused: root.matches(":focus-visible"),
      supportsHover: matchMedia("(hover: hover)").matches,
      colors: { default: css.getPropertyValue("--codex-link-primary-text").trim(),
        hover: css.getPropertyValue("--codex-link-primary-text-hover").trim() },
      nodes: { outer: describe(root), mention: describe(root.querySelector(".md-inline-file-mention")!),
        label: describe(root.querySelector(".md-file-chip-label")!), name: describe(root.querySelector(".md-file-chip-name")!) } };
  });
}

function rgbForHex(hex: string) {
  expect(hex).toMatch(/^#[a-f\d]{6}$/i);
  return `rgb(${[1, 3, 5].map(index => parseInt(hex.slice(index, index + 2), 16)).join(", ")})`;
}

async function nativePageObservation(app: ElectronApplication, url: string): Promise<Fact | null> {
  return app.evaluate(async ({ BrowserWindow }, expectedUrl) => {
    const qa = BrowserWindow.getAllWindows()[0];
    const child = qa.contentView.children.find(view => "webContents" in view
      && (view as Electron.WebContentsView).webContents.getURL() === expectedUrl) as Electron.WebContentsView | undefined;
    if (!child || child.webContents.isLoading()) return null;
    return { windowId: qa.id, webContentsId: child.webContents.id, bounds: child.getBounds(),
      url: child.webContents.getURL(), title: child.webContents.getTitle(), zoom: qa.webContents.getZoomFactor(),
      document: await child.webContents.executeJavaScript('({ title:document.title, marker:document.querySelector("#real-html-marker")?.textContent, url:location.href })') };
  }, url);
}

function coldTranscript(profile: string, conversationId: string): Fact {
  const script = [
    "import json,sys",
    "from pathlib import Path",
    "from backend.conversations.repository import ConversationRepository",
    "repository=ConversationRepository(Path(sys.argv[1]))",
    "record=repository.get_conversation(sys.argv[2])",
    "summary=repository.get_conversation_summary(sys.argv[2])",
    'print(json.dumps({"record":record.to_dict(),"summary":summary.to_dict()},ensure_ascii=False))',
  ].join("\n");
  return JSON.parse(execFileSync(pythonExecutable(), ["-c", script, path.join(profile, "data", "conversations"), conversationId], {
    cwd: repoRoot, env: { ...process.env, MINICODE_STATE_ROOT: profile }, encoding: "utf8", maxBuffer: 16 * 1024 * 1024,
  }));
}

async function isolateQaWindow(app: ElectronApplication) {
  await app.evaluate(({ BrowserWindow }) => {
    const qa = BrowserWindow.getAllWindows()[0];
    qa.webContents.setBackgroundThrottling(false);
    qa.setIgnoreMouseEvents(true);
    qa.setContentSize(1440, 960);
    qa.hide();
  });
}

async function holdForNativeFocusCheck(app: ElectronApplication, page: Page, conversationId: string, draft: string) {
  await page.getByRole("button", { name: linkLabel, exact: true }).scrollIntoViewIfNeeded();
  await app.evaluate(({ BrowserWindow }) => {
    const qa = BrowserWindow.getAllWindows()[0];
    qa.setTitle("MiniCode HTML / CUA Focus QA");
    qa.setIgnoreMouseEvents(false);
    qa.showInactive();
  });
  const continueFile = path.join(evidenceRoot, "native-focus-continue.local.json");
  const snapshots: Fact[] = [];
  const snapshot = () => app.evaluate(async ({ BrowserWindow, webContents }) => {
    const qa = BrowserWindow.getAllWindows()[0];
    const focused = webContents.getFocusedWebContents();
    const main = await qa.webContents.executeJavaScript(`(() => {
      const state = window.__zustandStore.getState(), active = document.activeElement;
      return { conversationId:state.conversationId,draft:state.draft,rightStackTab:state.rightStackTab,
        fileTabs:state.workspaceFileTabs,activeElement:{tag:active?.tagName,role:active?.getAttribute('role'),
          label:active?.getAttribute('aria-label'),className:active?.className} };
    })()`);
    const children = await Promise.all(qa.contentView.children.filter(view => "webContents" in view).map(async view => {
      const contents = (view as Electron.WebContentsView).webContents;
      return { id:contents.id,url:contents.getURL(),focused:contents.isFocused(),
        document:await contents.executeJavaScript('({url:location.href,hash:location.hash,activeId:document.activeElement?.id,input:document.querySelector("#real-cua-input")?.value})') };
    }));
    return { windowId:qa.id,windowFocused:qa.isFocused(),mainWebContentsId:qa.webContents.id,
      focusedWebContentsId:focused?.id,main,children };
  });
  snapshots.push({ at:Date.now(),state:await snapshot() });
  await writeFile(path.join(evidenceRoot, "native-focus-ready.local.json"), JSON.stringify({
    phase:"ready for actual OS input",app:"com.github.Electron",title:"MiniCode HTML / CUA Focus QA",
    conversationId,draft,continueFile,initial:snapshots[0],
  },null,2));
  const deadline = Date.now() + 600_000;
  let receipt: Fact | undefined;
  while (Date.now() < deadline) {
    try { receipt = JSON.parse(await readFile(continueFile,"utf8")); break; }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    const state = await snapshot();
    if (JSON.stringify(state) !== JSON.stringify(snapshots.at(-1)?.state)) {
      snapshots.push({ at:Date.now(),state });
      await writeFile(path.join(evidenceRoot,"native-focus-observations.local.json"),JSON.stringify(snapshots,null,2));
    }
    await new Promise(resolve => setTimeout(resolve,400));
  }
  snapshots.push({ at:Date.now(),state:await snapshot() });
  await writeFile(path.join(evidenceRoot,"native-focus-observations.local.json"),JSON.stringify(snapshots,null,2));
  expect(receipt, "Actual OS focus check did not return a completion receipt").toBeTruthy();
  expect(snapshots.some(item => item.state.windowFocused && item.state.children.some((child: Fact) => child.focused))).toBe(true);
  expect(snapshots.some(item => item.state.windowFocused && item.state.focusedWebContentsId === item.state.mainWebContentsId
    && item.state.main.activeElement.label === "消息输入")).toBe(true);
  expect(snapshots.some(item => item.state.main.fileTabs.some((tab: Fact) => tab.line === 6 && tab.column === 5
    && tab.endLine === 6 && tab.endColumn === 22))).toBe(true);
  expect(snapshots.some(item => item.state.children.some((child: Fact) => child.document.hash === "#real-html-marker"))).toBe(true);
  expect(snapshots.at(-1)!.state.main).toMatchObject({conversationId,draft});
  return { receipt,snapshots };
}

test("HTML FILE LINK: real VM deliverable opens browser or located source with its actual owner", async () => {
  test.setTimeout(nativeHold ? 900_000 : 240_000);
  const testRoot = await mkdtemp(path.join(tmpdir(), "minicode-html-file-link-"));
  const profile = path.join(testRoot, "profile"), data = path.join(profile, "data");
  const workspacePath = path.join(testRoot, "AI测试");
  await mkdir(data, { recursive: true });
  await mkdir(workspacePath);
  const workspace = await realpath(workspacePath);
  const filename = path.join(workspace, "genghis-xiongnu.html"), fileUrl = pathToFileURL(filename).href;
  await mkdir(evidenceRoot, { recursive: true });
  await writeFile(path.join(profile, "desktop-preferences.json"), JSON.stringify({ localeOverride: "zh-CN", questionNotifications: false,
    confirmBeforeClose: "never", permissionNotifications: false, turnCompletionNotifications: "never" }));
  await writeFile(path.join(data, "active_workspace.json"), JSON.stringify({ root: workspace }));
  await writeFile(path.join(data, "trusted_workspaces.json"), JSON.stringify({ version: 1, roots: [workspace] }));
  await writeFile(path.join(profile, "settings.json"), JSON.stringify({ agent: { code_mode_only: true, max_iterations: 8 }, memory: { enabled: false } }));
  if (process.platform === "darwin" && process.env.MINICODE_E2E_ISOLATION_ROOT
    && process.env.MINICODE_CONTROL_E2E_EXTERNAL_SANDBOX === "1") {
    await writeFile(path.join(profile, "system.toml"), 'sandbox_mode = "external-sandbox"\n');
  }
  const provider = new HtmlLinkProvider(filename), incoming: Fact[] = [], outgoing: Fact[] = [], observations: Fact[] = [];
  const providerUrl = await provider.start();
  let app: ElectronApplication | undefined, page: Page | undefined;
  let conversationId = "", nativeEvents: Fact[] = [], durable: Fact | undefined, observerAttached = false;
  try {
    app = await launch(profile, providerUrl);
    page = await app.firstWindow();
    await isolateQaWindow(app);
    await expect.poll(() => page!.evaluate(() => Boolean((window as any).__zustandStore?.getState().isConnected)), { timeout: 60_000 }).toBe(true);
    expect(page.url()).toBe(pathToFileURL(frontendFile()).href);
    const cdp = await page.context().newCDPSession(page);
    await cdp.send("Network.enable");
    cdp.on("Network.webSocketFrameReceived", ({ response }) => { if (response.opcode === 1) incoming.push(JSON.parse(response.payloadData)); });
    cdp.on("Network.webSocketFrameSent", ({ response }) => { if (response.opcode === 1) outgoing.push(JSON.parse(response.payloadData)); });
    await page.evaluate(() => {
      const evidence = { events: [] as Fact[], unsubscribe: () => {} };
      evidence.unsubscribe = (window as any).__MINICODE_RUNTIME__.desktop.embeddedBrowser.onEvent((event: Fact) => {
        evidence.events.push({ at: Date.now(), event });
      });
      (window as any).__minicodeHtmlLinkObservation = evidence;
    });
    observerAttached = true;
    await page.evaluate(async root => {
      const state = (window as any).__zustandStore.getState();
      state.setWorkingDirectory(root);
      await state.createConversation({ bindWorkspace: true, workspaceRoot: root, appMode: "cowork" });
    }, workspace);
    await expect.poll(() => page!.evaluate(() => (window as any).__zustandStore.getState().conversationId), { timeout: 30_000 }).toBeTruthy();
    conversationId = await page.evaluate(() => (window as any).__zustandStore.getState().conversationId);
    expect(await page.evaluate(() => (window as any).__zustandStore.getState().setPermissionMode("bypass"))).toBe(true);
    const composer = page.locator(".composer-input-region").getByRole("textbox", { name: "消息输入", exact: true });
    await composer.fill("HTML_FILE_LINK_TASK: 用代码模式创建并读回 HTML，然后提供普通链接与第 6 行定位链接。");
    await composer.press("Enter");
    const answer = page.locator('.assistant-cell-wrap[data-streaming="false"]').filter({ hasText: finalMarker });
    await expect(answer).toHaveCount(1, { timeout: 45_000 });
    await expect.poll(() => page!.evaluate(() => (window as any).__zustandStore.getState().isStreaming)).toBe(false);
    expect(provider.failures).toEqual([]);
    const vmCalls = incoming.filter(event => event.type === "tool_call" && event.name === "exec" && event.args?.code === provider.code);
    expect(vmCalls).toHaveLength(1);
    const writes = incoming.filter(event => event.type === "tool_call" && event.name === "apply_patch");
    const reads = incoming.filter(event => event.type === "tool_call" && event.name === "exec_command");
    expect(writes).toHaveLength(1);
    expect(reads).toHaveLength(1);
    expect(writes[0]).toMatchObject({ args: { patch: provider.patch }, call_source: { kind: "code_mode" } });
    expect(reads[0]).toMatchObject({ args: { cmd: provider.readCommand, login: false }, call_source: { kind: "code_mode" } });
    const nested = [writes[0], reads[0]];
    expect(new Set(nested.map(call => call.id)).size).toBe(2);
    for (const call of nested) {
      const results = incoming.filter(event => event.type === "tool_result" && event.id === call.id);
      expect(results).toHaveLength(1);
      expect(results[0]).toMatchObject({ status: "success", is_error: false, call_source: call.call_source });
    }
    const vmIds = new Set(incoming.filter(event => event.type === "tool_call" && ["exec", "wait"].includes(event.name)).map(event => event.id));
    const completed = incoming.filter(event => event.type === "tool_result" && vmIds.has(event.id)).map(event => JSON.parse(event.summary) as Fact)
      .filter(report => report.status === "completed");
    expect(completed).toHaveLength(1);
    expect(completed[0].output.join("\n")).toContain(documentMarker);
    // The native V1 host returns plain text items. The delegate's call_source
    // carries the actual identities, even when the text omits a forwarding ID.
    expect(nested.map(call => call.call_source)).toEqual(["tool-1", "tool-2"].map(runtime_call_id => ({
      kind: "code_mode", parent_call_id: vmCalls[0].id, cell_id: completed[0].cell_id, runtime_call_id,
    })));
    expect(completed[0].output_tool_call_ids).toEqual(["", ""]);
    expect(completed[0].output.map((line: string) => JSON.parse(line))).toMatchObject([
      { content: incoming.find(event => event.type === "tool_result" && event.id === writes[0].id)?.summary, is_error: false },
      { output: html, exit_code: 0 },
    ]);
    expect(provider.requests.some(request => request.main && request.report?.status === "completed"
      && request.report.output.includes(documentMarker))).toBe(true);
    expect(await readFile(filename, "utf8")).toBe(html);
    await writeFile(path.join(evidenceRoot, "generated-html.local.html"), await readFile(filename));
    await expect.poll(() => {
      durable = coldTranscript(profile, conversationId);
      return durable.record.transcript.filter((message: Fact) => message.role === "assistant" && message.content === provider.markdown).length;
    }).toBe(1);
    expect(durable!.record).toMatchObject({ id: conversationId, execution_cwd: workspace, workspace_root: workspace });
    expect(durable!.summary).toMatchObject({ id: conversationId, execution_cwd: workspace, workspace_root: workspace,
      message_count: durable!.record.transcript.length, summary: durable!.record.summary });
    expect(JSON.stringify(durable!.record.transcript)).toContain(documentMarker);
    const plain = answer.getByRole("button", { name: linkLabel, exact: true });
    const located = answer.getByRole("button", { name: locatedLabel, exact: true });
    await expect(plain).toHaveClass(/md-inline-file-link/);
    await expect(plain).toHaveAttribute("title", filename);
    await expect(located).toHaveAttribute("title", filename);
    await expect(answer).not.toContainText(`[${linkLabel}](<`);
    const draft = "HTML_LINK_UNSENT_DRAFT：保留这段输入与当前工作区。";
    await composer.fill(draft);
    const draftId = await page.evaluate(() => (window as any).__zustandStore.getState().activeConversationDraftId);
    await page.mouse.move(0, 0);
    const initial = await linkAppearance(plain);
    expect(initial.nodes.outer.color).toBe(rgbForHex(initial.colors.default));
    observations.push({ phase: "rendered-link", appearance: initial, durable,
      scale: await page.evaluate(() => ({ dpr: devicePixelRatio, width: innerWidth, height: innerHeight,
        fontUi: getComputedStyle(document.documentElement).getPropertyValue("--font-ui") })) });
    await capture(app, page, "00-real-vm-html-rendered-link-and-draft");

    await presentQaWindow(app);
    await plain.click();
    await expect.poll(() => page!.evaluate(() => (window as any).__zustandStore.getState().rightStackTab)).toBe("browser");
    const list = () => page!.evaluate(owner => (window as any).__MINICODE_RUNTIME__.desktop.embeddedBrowser.list({ conversationId: owner }), conversationId) as Promise<Fact[]>;
    await expect.poll(async () => (await list()).filter(target => target.url === fileUrl && target.title === linkLabel && !target.loading).length).toBe(1);
    const target = (await list()).find(item => item.url === fileUrl)!;
    expect(target.active).toBe(true);
    const address = page.getByRole("textbox", { name: "搜索或输入网址", exact: true });
    const defaultAddress = await address.inputValue();
    await address.focus();
    await expect(address).toHaveValue(fileUrl);
    await composer.focus();
    await expect(page.getByRole("tab", { name: linkLabel, exact: true })).toBeVisible();
    await expect.poll(() => page!.evaluate(({ id, owner }) => (window as any).__minicodeHtmlLinkObservation.events.some((entry: Fact) =>
      entry.event.id === id && entry.event.conversationId === owner && entry.event.conversation_id === owner), { id: target.id, owner: conversationId })).toBe(true);
    let nativePage: Fact | null = null;
    await expect.poll(async () => { nativePage = await nativePageObservation(app!, fileUrl); return nativePage?.document.marker; }).toBe(documentMarker);
    expect(nativePage!.url).toBe(fileUrl);
    expect(nativePage!.title).toBe(linkLabel);
    expect(nativePage!.document).toEqual({ title: linkLabel, marker: documentMarker, url: fileUrl });
    expect(nativePage!.bounds.width).toBeGreaterThan(0);
    expect(nativePage!.bounds.height).toBeGreaterThan(0);
    expect(await page.evaluate(() => (window as any).__zustandStore.getState().workspaceFileTabs)).toEqual([]);
    observations.push({ phase: "plain-html-browser", target, nativePage, defaultAddress });
    const browserPng = await app.evaluate(async ({ BrowserWindow }, expectedUrl) => {
      const child = BrowserWindow.getAllWindows()[0].contentView.children.find(view => "webContents" in view
        && (view as Electron.WebContentsView).webContents.getURL() === expectedUrl) as Electron.WebContentsView;
      return (await child.webContents.capturePage()).toPNG().toString("base64");
    }, fileUrl);
    await writeFile(path.join(evidenceRoot, "01a-real-html-webcontents-view.png"), Buffer.from(browserPng, "base64"));
    await capture(app, page, "01-plain-click-real-native-html-browser");

    await presentQaWindow(app);
    // 49173 ignores pointer activation over a noncollapsed document selection.
    // Leave address editing through the composer before exercising the modifier.
    await composer.press("ArrowRight");
    await expect(composer).toHaveText(draft);
    expect(await page.evaluate(() => document.getSelection()?.isCollapsed)).toBe(true);
    const modifier = await page.evaluate(() => /Mac|iPhone|iPad|iPod/.test(navigator.platform) ? "Meta" : "Control");
    const isPreview = (request: Request) => request.method() === "GET"
      && new URL(request.url()).pathname === "/api/workspace/browser-preview"
      && new URL(request.url()).searchParams.get("path") === "genghis-xiongnu.html";
    const previewRequests: Request[] = [], failures: string[] = [];
    const onComplete = (request: Request) => { if (isPreview(request)) previewRequests.push(request); };
    const onFailure = (request: Request) => { if (isPreview(request)) failures.push(request.failure()?.errorText ?? "failed"); };
    page.on("requestfinished", onComplete);
    page.on("requestfailed", onFailure);
    try {
      await plain.click({ modifiers: [modifier as "Meta" | "Control"] });
      await expect.poll(() => page!.evaluate(() => {
        const s = (window as any).__zustandStore.getState();
        const file = s.workspaceFileTabs.find((tab: Fact) => s.rightStackTab === "file:" + tab.id);
        return { connected: s.isConnected, path: file?.path, owner: file?.owner?.conversationId };
      })).toEqual({ connected: true, path: "genghis-xiongnu.html", owner: conversationId });
      await expect.poll(async () => ({
        complete: previewRequests.length > 0, failures, rendered: await page!.getByTestId("file-viewer-html-preview").count(),
      }), { timeout: 12_000 }).toMatchObject({ complete: true, rendered: 1 });
    } finally {
      page.off("requestfinished", onComplete);
      page.off("requestfailed", onFailure);
    }
    const response = await previewRequests[0].response();
    if (!response) throw new Error("The completed HTML preview request has no response");
    expect(response.status()).toBe(200);
    const previewUrl = new URL(response.url()), previewBody = await response.json();
    expect(Object.fromEntries(previewUrl.searchParams)).toMatchObject({ conversation_id: conversationId, execution_cwd: workspace,
      browser_root: workspace, path: "genghis-xiongnu.html" });
    expect(previewUrl.searchParams.get("session_id")).toBeTruthy();
    expect(previewBody.content).toBe(html);
    const viewer = page.getByRole("region", { name: `文件查看器：${linkLabel}`, exact: true });
    await expect(viewer).toBeVisible();
    const htmlPreview = viewer.getByTestId("file-viewer-html-preview");
    await expect(htmlPreview).toBeVisible();
    await expect(htmlPreview).toHaveAttribute("srcdoc", html);
    await expect(htmlPreview.contentFrame().getByRole("heading", { name: documentMarker })).toBeVisible();
    const goToLine = viewer.getByRole("button", { name: "转到行 (Ctrl+G)", exact: true });
    const lineInput = viewer.getByRole("textbox", { name: "行号", exact: true });
    await goToLine.click();
    await lineInput.fill("2.5");
    await lineInput.press("Enter");
    await expect(lineInput).toHaveAttribute("aria-invalid", "true");
    await expect(htmlPreview.contentFrame().getByRole("heading", { name: documentMarker })).toBeVisible();
    await lineInput.press("Escape");
    await expect(goToLine).toBeFocused();
    await expect(lineInput).toHaveCount(0);
    await expect(htmlPreview).toBeVisible();
    const jumpTarget = viewer.locator('.mc-file-viewer-line[data-jump-target="true"]');
    for (const [input, number, text] of [["-1", "14", ""], ["-2", "13", "</html>"]]) {
      await goToLine.press("Control+g");
      await expect(lineInput).toBeFocused();
      await expect(lineInput).toHaveValue("");
      await lineInput.fill(input);
      await lineInput.press("Enter");
      await expect(htmlPreview).toHaveCount(0);
      await expect(jumpTarget).toHaveAttribute("data-line-number", number);
      await expect(jumpTarget.locator("code")).toHaveText(text);
      await expect(jumpTarget).toBeInViewport();
      await viewer.getByRole("button", { name: "查看预览", exact: true }).click();
      await expect(htmlPreview.contentFrame().getByRole("heading", { name: documentMarker })).toBeVisible();
    }
    await viewer.getByRole("button", { name: "查看源代码", exact: true }).click();
    await expect(htmlPreview).toHaveCount(0);
    await expect(viewer.locator(".mc-file-viewer-code")).toContainText(documentMarker);
    const fileTab = await page.evaluate(() => (window as any).__zustandStore.getState().workspaceFileTabs[0]);
    expect(fileTab).toMatchObject({ title: linkLabel, path: "genghis-xiongnu.html", open: true, isPreview: false,
      owner: { scopeId: `conversation:${conversationId}`, conversationId, executionCwd: workspace, browserRoot: workspace } });
    expect(fileTab.line).toBeUndefined();
    expect(fileTab.column).toBeUndefined();
    expect(await page.evaluate(() => (window as any).__zustandStore.getState().rightStackTab)).toBe(`file:${fileTab.id}`);
    observations.push({ phase: "modified-html-source", modifier, fileTab, request: response.url(), preview: previewBody });
    await capture(app, page, "02-modified-click-real-html-file-viewer");

    await presentQaWindow(app);
    await located.click();
    await expect.poll(() => page!.evaluate(id => (window as any).__zustandStore.getState().workspaceFileTabs.find((tab: Fact) => tab.id === id)?.line, fileTab.id)).toBe(6);
    const locatedTab = await page.evaluate(id => (window as any).__zustandStore.getState().workspaceFileTabs.find((tab: Fact) => tab.id === id), fileTab.id);
    expect(locatedTab).toMatchObject({ ...fileTab, line: 6, column: 1, isPreview: false, showChanges: false });
    expect(locatedTab.locationRequestId).toBeTruthy();
    const row = viewer.locator('.mc-file-viewer-line[data-file-row="5"]');
    await expect(row).toBeVisible();
    await expect(jumpTarget).toHaveCount(0);
    await expect(row.locator(".mc-file-viewer-number")).toHaveText("6");
    await expect(row.locator("code")).toHaveText(html.split("\n")[5]);
    const finalTargets = await list();
    expect(finalTargets).toHaveLength(1);
    expect(finalTargets[0]).toMatchObject({ id: target.id, title: linkLabel, url: fileUrl, loading: false });
    expect(await page.evaluate(() => (window as any).__zustandStore.getState().workspaceFileTabs.length)).toBe(1);
    observations.push({ phase: "located-html-source", locatedTab, targets: finalTargets, row: await row.innerText() });
    await capture(app, page, "03-located-click-real-row-six");

    // Collect all visual states before asserting decorations, so a real hover
    // regression cannot prevent the independent functional/capture evidence.
    await presentQaWindow(app);
    await composer.focus();
    await page.mouse.move(0, 0);
    const idle = await linkAppearance(plain);
    await capture(app, page, "04-link-idle-no-underline");
    await presentQaWindow(app);
    await plain.hover();
    const hover = await linkAppearance(plain);
    await capture(app, page, "05-link-hover-no-underline");
    await presentQaWindow(app);
    await page.mouse.move(0, 0);
    await page.keyboard.press("Tab");
    await plain.focus();
    const focus = await linkAppearance(plain);
    await capture(app, page, "06-link-keyboard-focus-no-underline");
    observations.push({ phase: "link-visual-states", idle, hover, focus });
    expect(idle.hovered).toBe(false);
    expect(idle.focused).toBe(false);
    expect(hover.supportsHover).toBe(true);
    expect(hover.hovered).toBe(true);
    expect(focus.focused).toBe(true);
    expect(idle.nodes.mention.color).toBe(rgbForHex(idle.colors.default));
    expect(hover.nodes.mention.color).toBe(rgbForHex(hover.colors.hover));
    expect(focus.nodes.mention.color).toBe(rgbForHex(focus.colors.hover));
    expect(focus.nodes.outer.outlineStyle).toBe("none");
    expect(focus.nodes.outer.boxShadow).toBe("none");
    expect(focus.nodes.mention.boxShadow).not.toBe("none");
    for (const state of [idle, hover, focus]) {
      for (const name of ["outer", "mention", "label", "name"] as const) {
        expect(state.nodes[name].decoration).toBe("none");
        expect(state.nodes[name].weight).toBe(idle.nodes[name].weight);
        expect(state.nodes[name].family).toBe(idle.nodes[name].family);
      }
    }
    await expect(composer).toHaveAttribute("contenteditable", "true");
    await expect(composer).toHaveText(draft);
    expect(await page.evaluate(() => (window as any).__zustandStore.getState().draft)).toBe(draft);
    expect(await page.evaluate(() => (window as any).__zustandStore.getState().conversationId)).toBe(conversationId);
    expect(await page.evaluate(() => (window as any).__zustandStore.getState().workingDirectory)).toBe(workspace);
    expect(await page.evaluate(() => (window as any).__zustandStore.getState().activeConversationDraftId)).toBe(draftId);
    expect(await readFile(filename, "utf8")).toBe(html);
    expect(provider.failures).toEqual([]);

    await presentQaWindow(app);
    await answer.getByRole("button", { name: anchorLabel, exact: true }).click();
    const anchorUrl = `${fileUrl}#real-html-marker`;
    await expect.poll(async () => (await list()).some(item => item.url === anchorUrl && !item.loading)).toBe(true);
    await expect.poll(async () => (await nativePageObservation(app!, anchorUrl))?.document.url).toBe(anchorUrl);
    await answer.getByRole("button", { name: rangeLabel, exact: true }).click();
    await expect.poll(() => page!.evaluate(() => (window as any).__zustandStore.getState().workspaceFileTabs[0])).toMatchObject({
      line:6,column:5,endLine:6,endColumn:22,owner:{conversationId,executionCwd:workspace},
    });
    await expect(composer).toHaveText(draft);
    observations.push({ phase:"html-fragment-and-range",anchorUrl,
      fileTab:await page.evaluate(() => (window as any).__zustandStore.getState().workspaceFileTabs[0]) });
    await capture(app,page,"07-real-html-fragment-and-range");

    // The app's default environment preparation publishes CUA. No runtime MCP
    // configuration or browser transport is supplied by this fixture.
    await presentQaWindow(app);
    await plain.click();
    await composer.fill("CUA_BROWSER_TASK: 读取真实浏览器库存，在现有 HTML 页截图、点按和输入，再保留一次真实脚本错误。");
    await composer.press("Enter");
    const cuaAnswer = page.locator('.assistant-cell-wrap[data-streaming="false"]').filter({hasText:cuaFinalMarker});
    await expect.poll(async () => provider.failures.length > 0 || await cuaAnswer.count() === 1, {timeout:90_000}).toBe(true);
    expect(provider.failures).toEqual([]);
    await expect(cuaAnswer).toHaveCount(1);
    await expect.poll(() => page!.evaluate(() => (window as any).__zustandStore.getState().isStreaming)).toBe(false);
    expect(provider.failures).toEqual([]);
    const cuaFrames = incoming.filter(event => event.type === "tool_call" && event.name === "mcp__cua_repl__js");
    const cuaCalls = [...new Map(cuaFrames.map(call => [call.id, call])).values()];
    expect(cuaCalls).toHaveLength(3);
    expect(cuaCalls.map(call => call.args.title)).toEqual(cuaTitles);
    for(const call of cuaCalls) {
      expect(cuaFrames.filter(frame => frame.id === call.id).map(frame => frame.status)).toEqual(["pending","running"]);
      expect(call.mcp_source).toMatchObject({server:"cua_repl",tool:"js"});
    }
    const cuaResults = cuaCalls.map(call => {
      const results = incoming.filter(event => event.type === "tool_result" && event.id === call.id);
      expect(results).toHaveLength(1);
      return results[0];
    });
    expect(cuaResults[1]).toMatchObject({status:"success",is_error:false,
      mcp_source:{server:"cua_repl",tool:"js",result_meta:{"codex/toolSurface":{kind:"browserUse",backend:"iab"}}}});
    expect(cuaResults[2]).toMatchObject({status:"failed",is_error:true,
      mcp_source:{server:"cua_repl",tool:"js",result_meta:{}}});
    const originalImage = cuaResults[1].mcp_result.content.find((block: Fact) => block.type === "image");
    expect(originalImage.mimeType).toBe("image/png");
    const originalPng = Buffer.from(originalImage.data,"base64");
    expect(originalPng.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10]))).toBe(true);
    expect(originalPng.subarray(12,16).toString("ascii")).toBe("IHDR");
    const dimensions = {width:originalPng.readUInt32BE(16),height:originalPng.readUInt32BE(20)};
    expect(dimensions.width).toBeGreaterThan(1);
    expect(dimensions.height).toBeGreaterThan(1);
    await writeFile(path.join(evidenceRoot,"08a-original-cua-page-screenshot.png"),originalPng);
    const screenshotSha = createHash("sha256").update(originalPng).digest("hex");
    const cuaProcess = page.locator(".chat-turn-process").last();
    await expect(cuaProcess).toHaveAttribute("data-collapsed","true");
    await expect(cuaProcess).not.toContainText("SyntaxError");
    await cuaProcess.getByRole("button",{name:"展开处理步骤",exact:true}).click();
    await expect(cuaProcess.locator(".mc-mcp-call")).toHaveCount(3);
    await expect(cuaProcess.locator(".exec-cell, .activity-cell-failed, .activity-cell-generic-summary")).toHaveCount(0);
    const browserCall = cuaProcess.locator(`[data-mcp-call-id="${cuaCalls[1].id}"]`);
    await expect(browserCall.locator('[data-source-icon="web-browser-cursor-light-16"]')).toHaveCount(1);
    await browserCall.getByRole("button",{name:cuaTitles[1],exact:true}).click();
    await expect(browserCall.getByRole("img",{name:"工具返回的图像",exact:true})).toHaveAttribute("src",`data:image/png;base64,${originalImage.data}`);
    expect(await browserCall.locator(".mc-mcp-call-detail-content").evaluate(element => getComputedStyle(element).paddingTop)).toBe("12px");
    const syntaxCall = cuaProcess.locator(`[data-mcp-call-id="${cuaCalls[2].id}"]`);
    await expect(syntaxCall).not.toContainText("SyntaxError");
    await syntaxCall.getByRole("button",{name:cuaTitles[2],exact:true}).click();
    await expect(syntaxCall).toContainText("SyntaxError");
    await waitForCallDetails(syntaxCall);
    const rawTrigger = syntaxCall.getByRole("button",{name:"显示原始工具调用输出",exact:true});
    await rawTrigger.click();
    const rawDialog = page.getByRole("dialog",{name:"原始 cua_repl.js 工具调用输出",exact:true});
    await expect(rawDialog).toBeVisible();
    expect(await rawDialog.locator("code").evaluate(element => JSON.parse(element.textContent || "{}").result)).toEqual(cuaResults[2].mcp_result);
    await rawDialog.getByRole("button",{name:"关闭对话框",exact:true}).press("Escape");
    await expect(rawTrigger).toBeFocused();
    await composer.fill(draft);
    observations.push({phase:"production-cua-live",calls:cuaCalls,results:cuaResults,screenshot:{...dimensions,sha256:screenshotSha}});
    await capture(app,page,"08-production-cua-single-invocation-owners");
    await expect.poll(() => {
      durable = coldTranscript(profile,conversationId);
      return durable.record.transcript.flatMap((message: Fact) => message.tool_calls || [])
        .filter((call: Fact) => call.mcpSource?.server === "cua_repl").length;
    }).toBe(3);
    const durableCalls = durable!.record.transcript.flatMap((message: Fact) => message.tool_calls || [])
      .filter((call: Fact) => call.mcpSource?.server === "cua_repl");
    expect(durableCalls.map((call: Fact) => call.id)).toEqual(cuaCalls.map(call => call.id));
    for(let index=0;index<durableCalls.length;index++) expect(durableCalls[index].mcpResult).toEqual(cuaResults[index].mcp_result);
    nativeEvents = await page.evaluate(() => {
      const observation = (window as any).__minicodeHtmlLinkObservation;
      observation.unsubscribe();
      return observation.events;
    });
    observerAttached = false;
    const mainRequestCount = provider.requests.filter(request => request.main).length;
    await app.close();
    app = undefined;
    app = await launch(profile, providerUrl, !nativeHold);
    page = await app.firstWindow();
    await isolateQaWindow(app);
    await expect.poll(() => page!.evaluate(() => Boolean((window as any).__zustandStore?.getState().isConnected)),{timeout:60_000}).toBe(true);
    await expect.poll(() => page!.evaluate(() => (window as any).__zustandStore.getState().conversationId),{timeout:30_000}).toBe(conversationId);
    await presentQaWindow(app);
    const restoredProcess = page.locator(".chat-turn-process").last();
    if (!nativeHold) await expect.poll(() => cancelledLocalRestores(app!)).toBe(1);
    await expect(restoredProcess).toHaveAttribute("data-collapsed","true");
    await expect(restoredProcess).not.toContainText("SyntaxError");
    await restoredProcess.getByRole("button",{name:"展开处理步骤",exact:true}).click();
    await expect(restoredProcess.locator(".mc-mcp-call")).toHaveCount(3);
    const restoredBrowser = restoredProcess.locator(`[data-mcp-call-id="${cuaCalls[1].id}"]`);
    await expect(restoredBrowser.locator('[data-source-icon="web-browser-cursor-light-16"]')).toHaveCount(1);
    await restoredBrowser.getByRole("button",{name:cuaTitles[1],exact:true}).click();
    await expect(restoredBrowser.getByRole("img",{name:"工具返回的图像",exact:true})).toHaveAttribute("src",`data:image/png;base64,${originalImage.data}`);
    const restoredSyntax = restoredProcess.locator(`[data-mcp-call-id="${cuaCalls[2].id}"]`);
    await restoredSyntax.getByRole("button",{name:cuaTitles[2],exact:true}).click();
    await expect(restoredSyntax).toContainText("SyntaxError");
    await waitForCallDetails(restoredSyntax);
    const restoredRawTrigger = restoredSyntax.getByRole("button",{name:"显示原始工具调用输出",exact:true});
    await restoredRawTrigger.click();
    const restoredRawDialog = page.getByRole("dialog",{name:"原始 cua_repl.js 工具调用输出",exact:true});
    await expect(restoredRawDialog).toBeVisible();
    expect(await restoredRawDialog.locator("code").evaluate(element => JSON.parse(element.textContent || "{}").result)).toEqual(cuaResults[2].mcp_result);
    await restoredRawDialog.getByRole("button",{name:"关闭对话框",exact:true}).press("Escape");
    await expect(restoredRawTrigger).toBeFocused();
    expect(provider.requests.filter(request => request.main)).toHaveLength(mainRequestCount);
    const restoredComposer = page.locator(".composer-input-region").getByRole("textbox",{name:"消息输入",exact:true});
    await expect(restoredComposer).toHaveText(draft);
    observations.push({phase:"production-cua-cold-replay",durableCalls,mainRequestCount});
    await capture(app,page,"09-production-cua-cold-replay");
    if(nativeHold) observations.push({phase:"actual-os-input",...await holdForNativeFocusCheck(app,page,conversationId,draft)});
    expect(provider.failures).toEqual([]);
  } finally {
    if (page && observerAttached && !page.isClosed()) nativeEvents = await page.evaluate(() => {
      const observation = (window as any).__minicodeHtmlLinkObservation;
      observation.unsubscribe();
      return observation.events;
    });
    if (app) await app.close();
    await provider.close();
    await writeFile(path.join(evidenceRoot, "html-file-link-evidence.local.json"), JSON.stringify({
      boundary: "loopback model only; production VM, nested file IO, persisted transcript, WS, Markdown, HTTP, IPC and WebContentsView",
      testRoot, profile, workspace, filename, fileUrl, conversationId, frontend: frontendFile(), python: pythonExecutable(),
      observations, nativeEvents, providerRequests: provider.requests, fixtureFailures: provider.failures, incomingEvents: incoming, outgoingCommands: outgoing,
    }, null, 2));
  }
});
