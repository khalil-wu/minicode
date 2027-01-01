/** Controlled loopback Provider; production Electron, WebSocket and harness.
 * No store fixtures and no simulated backend/lifecycle events are used here.
 */
import { _electron as electron, expect, test, type Dialog, type ElectronApplication, type Page } from "@playwright/test";
import { createServer } from "node:http";
import { createServer as createPortServer } from "node:net";
import { createRequire } from "node:module";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { isolatedElectronArgs, electronFrontendEnv, hostShellCommand, frontendFile, pickComposerFiles, pythonExecutable, sourceEditor } from "./fixtures/electron";

type WireMessage = { role: string; content: string | Array<{ text?: string }>; tool_call_id?: string };
type ProviderRequest = { model: string; messages: WireMessage[]; tools?: Array<{ function: { name: string } }> };
type Fact = Record<string, any>;
const repoRoot = path.resolve(import.meta.dirname, "../../..");
const desktopRoot = path.join(repoRoot, "desktop");
const electronExecutable = createRequire(path.join(desktopRoot, "package.json"))("electron") as string;
const evidenceRoot = path.resolve(process.env.MINICODE_CONTROLLED_E2E_EVIDENCE_ROOT || path.join(repoRoot, "artifacts", "controlled-multiagent-e2e"));
const fixtureModel = "minicode-controlled-loopback";

class ControlledProvider {
  constructor(readonly version: "v1" | "v2" | "v2-mail" | "v2-error" | "queue-regen" | "root-provider-error" | "root-provider-retry" | "question-input" | "approval-timeout" = "v1") {}
  readonly requests: Fact[] = [];
  readonly failures: Fact[] = [];
  readonly counts = new Map<string, number>();
  readonly gates = new Map<string, () => void>();
  readonly server = createServer(async (request, response) => {
    if (request.method === "GET") {
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify({ object: "list", data: [{ id: fixtureModel, object: "model", owned_by: "controlled-test" }] }));
      return;
    }
    const buffers: Buffer[] = [];
    for await (const chunk of request) buffers.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(buffers).toString("utf8")) as ProviderRequest;
    const userText = body.messages.filter((message) => message.role === "user")
      .map((message) => typeof message.content === "string" ? message.content : message.content.map((part) => part.text || "").join("\n"))
      .findLast((text) => this.version === "approval-timeout" ? /CONTROLLED_APPROVAL_PARENT:/.test(text)
        : this.version === "question-input" ? /CONTROLLED_QUESTION_PARENT:/.test(text)
        : this.version === "root-provider-retry" ? /CONTROLLED_ROOT_PROVIDER_RETRY:/.test(text)
        : this.version === "root-provider-error" ? /CONTROLLED_ROOT_PROVIDER_ERROR:/.test(text)
        : this.version === "queue-regen" ? /CONTROLLED_QUEUE_(FIRST|BLOCK):/.test(text)
        : this.version === "v2-mail" ? /CONTROLLED_MAIL_(CHILD|PARENT)_[AB]:/.test(text)
        : this.version === "v2-error" ? /CONTROLLED_WAIT_ERROR_PARENT:/.test(text)
        : this.version === "v2" ? /CONTROLLED_WAIT_(CHILD|PARENT):/.test(text)
        : /CONTROLLED_(FOLLOWUP_A|WORKER_A|WORKER_B|PROVIDER_FAILURE|PREFLIGHT_REJECT|FAILURE_PARENT|MAIN|SHOULD_NOT_RUN)/.test(text)) || "";
    const route = !body.tools?.length ? "auxiliary"
      : userText.includes("CONTROLLED_APPROVAL_PARENT") ? "approval-parent"
      : userText.includes("CONTROLLED_QUESTION_PARENT") ? "question-parent"
      : userText.includes("CONTROLLED_ROOT_PROVIDER_RETRY") ? "root-provider-retry"
      : userText.includes("CONTROLLED_ROOT_PROVIDER_ERROR") ? "root-provider-error"
      : userText.includes("CONTROLLED_QUEUE_FIRST") ? "queue-first"
      : userText.includes("CONTROLLED_QUEUE_BLOCK") ? "queue-block"
      : userText.includes("CONTROLLED_MAIL_CHILD_") ? `mail-child-${userText.includes("CONTROLLED_MAIL_CHILD_A") ? "A" : "B"}`
      : userText.includes("CONTROLLED_MAIL_PARENT_") ? `mail-parent-${userText.includes("CONTROLLED_MAIL_PARENT_A") ? "A" : "B"}`
      : userText.includes("CONTROLLED_WAIT_ERROR_PARENT") ? "wait-error-parent"
      : userText.includes("CONTROLLED_WAIT_CHILD") ? "wait-child"
      : userText.includes("CONTROLLED_WAIT_PARENT") ? "wait-parent"
      : userText.includes("CONTROLLED_FOLLOWUP_A") ? "followup"
      : userText.includes("CONTROLLED_WORKER_A") ? "worker-a"
      : userText.includes("CONTROLLED_WORKER_B") ? "worker-b"
      : userText.includes("CONTROLLED_PROVIDER_FAILURE") ? "provider-failure"
      : userText.includes("CONTROLLED_PREFLIGHT_REJECT") ? "reject-parent"
      : userText.includes("CONTROLLED_FAILURE_PARENT") ? "failure-parent"
      : userText.includes("CONTROLLED_SHOULD_NOT_RUN") ? "unexpected-child" : "parent";
    const index = this.counts.get(route) || 0;
    this.counts.set(route, index + 1);
    this.requests.push({ at: Date.now(), route, index, model: body.model,
      roles: body.messages.map((message) => message.role), tools: body.tools?.map((tool) => tool.function.name) || [],
      toolReceipts: body.messages.filter((message) => message.role === "tool").map((message) => ({ id: message.tool_call_id, content: message.content })) });
    const spawnedId = (callId: string) => {
      const receipt = body.messages.findLast(message => message.role === "tool" && message.tool_call_id === callId);
      if (typeof receipt?.content !== "string") return;
      try {
        const value = JSON.parse(receipt.content);
        if (typeof value?.agent_id === "string" && value.agent_id) return value.agent_id as string;
      } catch { /* A failed tool has a plain-text observation. */ }
    };
    if (route === "root-provider-error") {
      response.writeHead(403, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: { message: "CONTROLLED_GATEWAY_POLICY_REASON: project policy disallows this model", type: "permission_error", code: "controlled_policy" } }));
      return;
    }
    if (route === "root-provider-retry" && index === 1) {
      await new Promise<void>((resolve) => this.gates.set("retry-second-error", resolve));
    }
    if (route === "root-provider-retry" && index === 2) {
      await new Promise<void>((resolve) => this.gates.set("retry-final-answer", resolve));
    }
    if (route === "root-provider-retry" && index < 2) {
      response.writeHead(index === 0 ? 429 : 503, { "content-type": "application/json", "retry-after": "0" });
      response.end(JSON.stringify({ error: index === 0
        ? { message: "CONTROLLED_RATE_LIMIT_REASON: regional quota is exhausted", type: "rate_limit_error", code: "controlled_quota" }
        : { message: "CONTROLLED_RETRY_GATEWAY_REASON: upstream queue was reset", type: "server_error", code: "controlled_retry" } }));
      return;
    }
    if (route === "provider-failure" || route === "unexpected-child") {
      response.writeHead(400, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: { message: "CONTROLLED_PROVIDER_ERROR", type: "invalid_request_error", code: "controlled_fixture" } }));
      return;
    }
    if (["worker-a", "worker-b", "wait-child", "queue-block", "question-parent", "approval-parent"].includes(route) && index === 0) {
      await new Promise<void>((resolve) => this.gates.set(route, resolve));
    }
    let content = "";
    let contractFailure = "";
    let calls: Array<{ id: string; type: "function"; function: { name: string; arguments: string } }> = [];
    const call = (name: string, args: Fact) => {
      if (!body.tools?.some((tool) => tool.function.name === name)) {
        contractFailure = `${route}: real tool schema ${name} was not exposed`;
        return;
      }
      calls = [{ id: `controlled-${route}-${index}`, type: "function", function: { name, arguments: JSON.stringify(args) } }];
    };
    if (this.version === "approval-timeout" && route === "approval-parent") {
      if (index === 0) call("exec_command", { cmd: hostShellCommand("Set-Content -LiteralPath approval-must-not-run.txt -Value \"unexpected\"", "printf '%s\\n' unexpected > approval-must-not-run.txt"), login: false });
      else content = "CONTROLLED_APPROVAL_FINAL";
    } else if (this.version === "question-input" && route === "question-parent") {
      if (index === 0) call("request_user_input", { questions: [{ id: "detail", header: "Detail",
        question: "How should the exact input be retained?", options: [{ label: "Keep", description: "Keep the supplied value." }] }] });
      else content = "CONTROLLED_QUESTION_FINAL";
    } else if (this.version === "root-provider-retry" && route === "root-provider-retry") {
      content = "CONTROLLED_ROOT_PROVIDER_RETRY_FINAL";
    } else if (this.version === "queue-regen" && route === "queue-first") {
      content = index === 0
        ? `CONTROLLED_QUEUE_FIRST_FINAL${userText.includes("workspace reference") ? "\n\n[工作区文件](controlled-workspace.md)" : ""}`
        : "CONTROLLED_QUEUE_REGENERATED";
    } else if (this.version === "queue-regen" && route === "queue-block") {
      content = "CONTROLLED_QUEUE_BLOCK_FINAL";
    } else if (this.version === "v2-mail" && route.startsWith("mail-")) {
      const round = route.endsWith("-A") ? "A" : "B";
      const value = round === "A" ? "CONTROLLED_FACT_A=alpha" : "CONTROLLED_FACT_B=beta";
      const file = round === "A" ? "fact-a.txt" : "fact-b.txt";
      const report = `CONTROLLED_REPORT_${round}: ${value}`;
      const done = `CONTROLLED_MAIL_DONE_${round}`;
      if (route.startsWith("mail-child")) {
        if (index === 0) call("exec_command", { cmd: hostShellCommand(`Get-Content -LiteralPath ${file}`, `cat ${file}`), login: false });
        else if (index === 1) {
          if (!body.messages.some(message => message.role === "tool" && String(message.content).includes(value))) {
            contractFailure = "Child did not read its actual file";
          }
          call("send_message", { target: "/root", message: report });
        } else content = done;
      } else if (index === 0) {
        const message = `CONTROLLED_MAIL_CHILD_${round}: Read ${file} and report its content to your parent.`;
        if (round === "A") call("spawn_agent", { task_name: "mail_audit", fork_turns: "none", message });
        else call("followup_task", { target: "/root/mail_audit", message });
      } else {
        const history = JSON.stringify(body.messages);
        if (history.includes(report) && history.includes(done)) content = `CONTROLLED_PARENT_RECEIVED_${round}: ${value}`;
        else if (index <= 4) call("wait_agent", { timeout_ms: 10_000 });
        else contractFailure = "Parent did not receive both the child message and completion";
      }
    } else if (this.version === "v2-error" && route === "wait-error-parent") {
      if (index === 0) call("wait_agent", { timeout_ms: 30001 });
      else {
        if (!JSON.stringify(body.messages).includes("timeout_ms must be at most 30000")) {
          contractFailure = "V2 parent did not receive the real wait-agent error";
        }
        content = "CONTROLLED_WAIT_ERROR_FINAL";
      }
    } else if (this.version === "v2" && route === "wait-parent") {
      if (index === 0) call("spawn_agent", { task_name: "wait_audit", fork_turns: "none",
        message: "CONTROLLED_WAIT_CHILD: Read fact-a.txt and return the exact fact." });
      else if (index <= 5) call("wait_agent", { timeout_ms: index === 5 ? 30000 : 100 });
      else {
        const history = JSON.stringify(body.messages);
        if (!history.includes("CONTROLLED_WAIT_CHILD_FINAL") || !history.includes("CONTROLLED_FACT_A=alpha")) {
          contractFailure = "V2 parent did not consume its actual child's completed file result";
        }
        content = "CONTROLLED_WAIT_PARENT_FINAL";
      }
    } else if (this.version === "v2" && route === "wait-child") {
      if (index === 0) call("exec_command", { cmd: hostShellCommand("Get-Content -LiteralPath fact-a.txt", "cat fact-a.txt"), login: false });
      else {
        const output = body.messages.filter(message => message.role === "tool").map(message => String(message.content)).join("\n");
        if (!output.includes("CONTROLLED_FACT_A=alpha")) contractFailure = "V2 child did not receive the actual file result";
        content = "CONTROLLED_WAIT_CHILD_FINAL: CONTROLLED_FACT_A=alpha";
      }
    } else if (route === "parent" && index < 6) {
      const receipts = body.messages.filter(message => message.role === "tool").map(message => String(message.content));
      const targets = [spawnedId("controlled-parent-0"), spawnedId("controlled-parent-1")];
      if (index < 2) {
        const letter = index ? "B" : "A";
        if (!index) content = "受控环境：让两个子智能体实际读取文件并向父代理报告。";
        call("multi_agent_v1__spawn_agent", { message: `Audit ${letter}\nCONTROLLED_WORKER_${letter}: Read fact-${letter.toLowerCase()}.txt and return its exact value.`,
          fork_context: false });
      } else if (targets.some(id => !id) || targets[0] === targets[1]) {
        contractFailure = "V1 spawn did not return both real agent ids";
      } else if (index === 4) {
        if (!["CONTROLLED_FACT_A=alpha", "CONTROLLED_FACT_B=beta"].every(fact => receipts.some(value => value.includes(fact)))) {
          contractFailure = "V1 wait did not return both child reports";
        }
        call("send_input", { target: targets[0], message: "CONTROLLED_FOLLOWUP_A: Read fact-a.txt once more and report the new final result." });
      } else {
        call("multi_agent_v1__wait_agent", { targets: [targets[index === 3 ? 1 : 0]], timeout_ms: 60_000 });
      }
    } else if (route === "worker-a" || route === "worker-b" || route === "followup") {
      const letter = route === "worker-b" ? "b" : "a";
      if (index === 0) call("exec_command", { cmd: hostShellCommand(`Get-Content -LiteralPath fact-${letter}.txt`, `cat fact-${letter}.txt`), login: false });
      else {
        const toolOutput = body.messages.filter((message) => message.role === "tool").map((message) => String(message.content)).join("\n");
        const fact = new RegExp(`CONTROLLED_FACT_${letter.toUpperCase()}=\\w+`).exec(toolOutput)?.[0];
        if (!fact) contractFailure = `${route}: actual file result did not contain its fixture fact`;
        const label = route === "followup" ? "CONTROLLED_FOLLOWUP_FINAL" : `CONTROLLED_CHILD_${letter.toUpperCase()}_FINAL`;
        content = `${label}: ${fact}`;
      }
    } else if (route === "reject-parent" && index === 0) {
      call("multi_agent_v1__spawn_agent", { message: "CONTROLLED_SHOULD_NOT_RUN", items: [{ type: "text", text: "CONTROLLED_SHOULD_NOT_RUN" }] });
    } else if (route === "failure-parent" && index === 0) {
      call("multi_agent_v1__spawn_agent", { message: "Provider failure\nCONTROLLED_PROVIDER_FAILURE", fork_context: false });
    } else if (route === "failure-parent" && index === 1) {
      const target = spawnedId("controlled-failure-parent-0");
      if (!target) contractFailure = "V1 failure test did not receive an agent id";
      call("multi_agent_v1__wait_agent", { targets: [target], timeout_ms: 60_000 });
    } else content = route === "auxiliary" ? "受控多 agent 验收" : route === "reject-parent" ? "CONTROLLED_REJECT_FINAL"
      : route === "failure-parent" ? "CONTROLLED_FAILURE_FINAL" : "CONTROLLED_MAIN_FINAL";
    if (contractFailure) {
      this.failures.push({ at: Date.now(), route, index, message: contractFailure });
      response.writeHead(400, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: { message: contractFailure, type: "controlled_fixture_contract_error" } }));
      return;
    }
    response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
    const stream = (delta: Fact, finishReason: string | null) => response.write(`data: ${JSON.stringify({ id: `chatcmpl-controlled-${route}-${index}`, object: "chat.completion.chunk", created: Math.floor(Date.now() / 1000), model: fixtureModel,
      choices: [{ index: 0, delta, finish_reason: finishReason }] })}\n\n`);
    stream({ role: "assistant" }, null);
    if (content) stream({ content }, null);
    if (calls.length) stream({ tool_calls: calls.map((item, toolIndex) => ({ index: toolIndex, ...item })) }, null);
    stream({}, calls.length ? "tool_calls" : "stop");
    response.end("data: [DONE]\n\n");
  });
  async start() {
    await new Promise<void>((resolve) => this.server.listen(0, "127.0.0.1", resolve));
    return `http://127.0.0.1:${(this.server.address() as { port: number }).port}/v1`;
  }
  releaseChildren() { for (const release of this.gates.values()) release(); this.gates.clear(); }
  async close() { this.releaseChildren(); await new Promise<void>((resolve, reject) => this.server.close((error) => error ? reject(error) : resolve())); }
}

async function workspaceFixtureRoot(prefix: string) {
  const tempRoot = await realpath(process.platform === "win32"
    ? path.join(process.env.SystemRoot!, "Temp") : tmpdir());
  return mkdtemp(path.join(tempRoot, prefix));
}

async function availablePort() {
  const server = createPortServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

async function launch(profile: string, providerUrl: string, offscreen = false) {
  const { ELECTRON_RUN_AS_NODE: _nodeMode, ...environment } = process.env;
  // Keep the caller's short IPC directory and verified Chromium paths in isolated runs.
  const isolated = offscreen && Boolean(process.env.MINICODE_E2E_ISOLATION_ROOT);
  const sandboxTemp = isolated ? tmpdir() : path.join(profile, "sandbox-temp");
  await mkdir(sandboxTemp, { recursive: true });
  const entry = isolated ? path.join(import.meta.dirname, "fixtures/offscreen-desktop.cjs")
    : offscreen ? path.join(profile, "offscreen-entry.cjs") : path.join(desktopRoot, "main.js");
  if (offscreen && !isolated) await writeFile(entry, `const { app } = require('electron');\napp.on('browser-window-created', (_, win) => { win.setPosition(-16000, -16000); win.show = win.showInactive.bind(win); });\nrequire(${JSON.stringify(path.join(desktopRoot, "main.js"))});\n`);
  const app = await electron.launch({ executablePath: electronExecutable, args: isolatedElectronArgs(entry, profile), cwd: desktopRoot,
    env: { ...environment, TEMP: sandboxTemp, TMP: sandboxTemp, TMPDIR: sandboxTemp,
      MINICODE_USER_DATA_DIR: profile, MINICODE_BACKEND_PORT: String(await availablePort()),
      ...electronFrontendEnv("", process.env.MINICODE_CONTROLLED_FRONTEND_FILE),
      MINICODE_CONFIG_DIR: path.join(profile, "config"),
      MINICODE_DISABLE_HARDWARE_ACCELERATION: "1", MINICODE_SYSTEM_CONFIG_FILE: path.join(profile, "absent-system.toml"),
      MINICODE_REQUIREMENTS_FILE: path.join(profile, "absent-requirements.toml"), MINICODE_MANAGED_SETTINGS_DIR: path.join(profile, "managed"),
      LLM_PROVIDER: "custom", CUSTOM_API_KEY: "controlled-loopback-key", CUSTOM_BASE_URL: providerUrl, CUSTOM_MODEL: fixtureModel,
      CUSTOM_WIRE_API: "chat", CUSTOM_REASONING_EFFORT: "", CUSTOM_SMALL_FAST_MODEL: "", CUSTOM_RESPONSES_REASONING_SUMMARY: "off",
      OPENAI_API_KEY: "", OPENAI_BASE_URL: "", OPENAI_MODEL: "", ANTHROPIC_API_KEY: "", ANTHROPIC_BASE_URL: "", ANTHROPIC_MODEL: "" } });
  // The production main process settles renderer unload after draft commits.
  // Observing prevents Playwright from also dismissing that same native dialog.
  app.context().on("dialog", dialog => { expect(dialog.type()).toBe("beforeunload"); });
  return app;
}

async function isolateQaWindow(app: ElectronApplication, page: Page) {
  if (process.env.MINICODE_E2E_ISOLATION_ROOT) {
    // offscreen-desktop already isolates the window at creation. On a cold
    // reopen firstWindow can still point at the initial blank document.
    await page.waitForURL(pathToFileURL(frontendFile(process.env.MINICODE_CONTROLLED_FRONTEND_FILE)).href,
      { waitUntil: "load", timeout: 60_000 });
    await page.waitForFunction(() => {
      const state = (window as any).__zustandStore?.getState();
      return state?.isConnected && state.composerDraftsReady;
    }, undefined, { timeout: 60_000 });
  }
  await app.evaluate(({ BrowserWindow }) => {
    const qaWindow = BrowserWindow.getAllWindows()[0];
    qaWindow.webContents.setBackgroundThrottling(false);
    qaWindow.setIgnoreMouseEvents(true);
    qaWindow.hide();
  });
}

async function capture(app: ElectronApplication, page: Page, name: string) {
  await app.evaluate(({ BrowserWindow }) => {
    const qaWindow = BrowserWindow.getAllWindows()[0];
    qaWindow.webContents.setBackgroundThrottling(false);
    if (qaWindow.isMinimized()) qaWindow.restore();
    qaWindow.showInactive();
  });
  await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  await page.waitForTimeout(250);
  const png = await app.evaluate(async ({ BrowserWindow }) => (await BrowserWindow.getAllWindows()[0].capturePage()).toPNG().toString("base64"));
  await writeFile(path.join(evidenceRoot, `${name}.png`), Buffer.from(png, "base64"));
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].hide());
}

async function attachWireEvidence(page: Page, incoming: Fact[], outgoing: Fact[]) {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Network.enable");
  cdp.on("Network.webSocketFrameReceived", ({ response }) => {
    if (response.opcode !== 1) return;
    const event = JSON.parse(response.payloadData);
    if (/^(subagent\.|tool_call$|tool_result$|done$|error$|control_request$|approval\.cancelled$|agent\.progress$|agent\.run\.)/.test(event.type)
      || event.type === "command.result" && event.command === "subagent.transcript") incoming.push(event);
  });
  cdp.on("Network.webSocketFrameSent", ({ response }) => {
    if (response.opcode !== 1) return;
    const command = JSON.parse(response.payloadData);
    if (/^(user_message|interrupt|control_response|conversation\.(create|switch)|subagent\.(status|transcript)|session\.restore)$/.test(command.type)) outgoing.push(command);
  });
}

async function sendPrompt(page: Page, content: string, final: string) {
  const composer = page.locator(".composer-input-region").getByRole("textbox", { name: "消息输入", exact: true });
  await expect(composer).toBeVisible();
  await expect(composer).toHaveAttribute("data-rich-composer", "");
  await composer.fill(content);
  await composer.press("Enter");
  await expect.poll(() => page.evaluate((marker) => (window as any).__zustandStore.getState().messages.some((message: any) => message.role === "assistant" && message.content.includes(marker)), final), { timeout: 60_000 }).toBe(true);
  await expect.poll(() => page.evaluate(() => (window as any).__zustandStore.getState().isStreaming), { timeout: 60_000 }).toBe(false);
}

async function readAgents(page: Page): Promise<Fact[]> {
  return page.evaluate(() => (window as any).__zustandStore.getState().subagents.map((agent: any) => ({
    id: agent.id, displayName: agent.displayName, objective: agent.objective, status: agent.status, agentPath: agent.agentPath,
    mailboxEpoch: agent.mailboxEpoch, startedAt: agent.startedAt, completedAt: agent.completedAt, workspaceRoot: agent.workspaceRoot,
    model: agent.model, resultContent: agent.resultContent, resultError: agent.resultError,
  })));
}

async function expectBackgroundAgentDetail(page: Page) {
  const detail = page.locator(".subagents-detail");
  // A V1 spawn runs in the background. The transcript stays read-only and the separate follow-up form owns editing.
  await expect(detail.locator(".subagents-transcript textarea, .subagents-transcript [role=textbox], .user-cell-wrap")).toHaveCount(0);
  const form = detail.locator("[data-subagent-interactive-composer]");
  const input = form.getByRole("textbox", { name: /向后台代理.*发送追问/ });
  const send = form.getByRole("button", { name: "发送", exact: true });
  await expect(input).toHaveValue("");
  await expect(send).toBeDisabled();
  await input.fill("Unsent instruction");
  await expect(send).toBeEnabled();
  await input.fill("");
  await expect(send).toBeDisabled();
}

async function openAgentRecord(page: Page, name: string) {
  const summary = page.locator("#thread-summary-panel");
  if (!await summary.isVisible()) await page.getByRole("button", { name: "切换摘要", exact: true }).click();
  await expect(summary).toBeVisible();
  await summary.getByRole("button", { name: `打开子智能体 ${name}`, exact: true }).click();
  await expect(page.locator(".subagents-detail")).toBeVisible();
}

test("CONTROLLED environment: real multi-agent start, follow-up, refusal, failure and durable desktop replay", async () => {
  test.setTimeout(240_000);
  const testRoot = await mkdtemp(path.join(tmpdir(), "minicode-controlled-multiagent-"));
  const profile = path.join(testRoot, "profile"), data = path.join(profile, "data");
  // Windows Temp avoids the user-home checkout; other platforms use their
  // actual canonical temp directory. The Git probe below verifies isolation.
  const fixtureRoot = await workspaceFixtureRoot("minicode-controlled-workspace-");
  const workspace = path.join(fixtureRoot, "workspace");
  await mkdir(data, { recursive: true });
  await mkdir(path.join(profile, "config"), { recursive: true });
  await mkdir(workspace, { recursive: true });
  const gitProbe = spawnSync("git", ["-C", workspace, "rev-parse", "--show-toplevel"], { encoding: "utf8" });
  expect(gitProbe.status, "The refusal fixture must have no real ancestor Git repository").toBe(128);
  expect(gitProbe.stderr).toContain("not a git repository");
  await mkdir(evidenceRoot, { recursive: true });
  await writeFile(path.join(workspace, "fact-a.txt"), "CONTROLLED_FACT_A=alpha\n");
  await writeFile(path.join(workspace, "fact-b.txt"), "CONTROLLED_FACT_B=beta\n");
  await writeFile(path.join(data, "active_workspace.json"), JSON.stringify({ root: workspace }));
  await writeFile(path.join(data, "trusted_workspaces.json"), JSON.stringify({ version: 1, roots: [workspace] }));
  await writeFile(path.join(profile, "desktop-preferences.json"), JSON.stringify({ localeOverride: "zh-CN", confirmBeforeClose: "never",
    turnCompletionNotifications: "never", permissionNotifications: false, questionNotifications: false }));
  await writeFile(path.join(profile, "settings.json"), JSON.stringify({ agent: { code_mode_only: false, max_iterations: 12 }, features: { memories: false, multi_agent: true } }));
  const provider = new ControlledProvider(), incoming: Fact[] = [], outgoing: Fact[] = [];
  const providerUrl = await provider.start();
  let app: ElectronApplication | undefined;
  const verdicts: Fact[] = [];
  try {
    app = await launch(profile, providerUrl, true);
    let page = await app.firstWindow();
    await isolateQaWindow(app, page);
    expect(await app.evaluate(({ app }) => app.getPath("userData"))).toBe(profile);
    await expect.poll(() => page.evaluate(() => Boolean((window as any).__zustandStore?.getState().isConnected)), { timeout: 60_000 }).toBe(true);
    expect(page.url()).toBe(pathToFileURL(frontendFile(process.env.MINICODE_CONTROLLED_FRONTEND_FILE)).href);
    await attachWireEvidence(page, incoming, outgoing);
    // These are the ordinary production workspace/conversation/permission
    // actions. Agent and message state is only read, never populated by tests.
    await page.evaluate(async (root) => {
      const store = (window as any).__zustandStore;
      store.getState().setWorkingDirectory(root);
      await store.getState().createConversation({ bindWorkspace: true, workspaceRoot: root, appMode: "cowork" });
    }, workspace);
    await expect.poll(() => page.evaluate(() => (window as any).__zustandStore.getState().conversationId), { timeout: 30_000 }).toBeTruthy();
    expect(await page.evaluate(() => (window as any).__zustandStore.getState().setPermissionMode("bypass"))).toBe(true);
    const composer = page.locator(".composer-input-region").getByRole("textbox", { name: "消息输入", exact: true });
    await expect(composer).toBeVisible();
    await expect(composer).toHaveAttribute("data-rich-composer", "");
    await composer.fill("CONTROLLED_MAIN: Exercise the local deterministic multi-agent audit.");
    await composer.press("Enter");
    await expect.poll(() => {
      if (provider.failures.length) throw new Error(JSON.stringify(provider.failures));
      return provider.gates.size;
    }, { timeout: 45_000 }).toBe(2);
    await expect.poll(() => incoming.filter((event) => event.type === "subagent.start").length, { timeout: 30_000 }).toBe(2);
    const live = await readAgents(page);
    expect(live.filter((agent) => agent.status === "running" && agent.startedAt > 0)).toHaveLength(2);
    await expect(page.locator(".collaboration-delegated-start")).toHaveCount(2);
    await page.getByRole("button", { name: "切换摘要", exact: true }).click();
    const summary = page.locator("#thread-summary-panel");
    await expect(summary).toBeVisible();
    await expect(summary).toHaveAttribute("data-surface", /^(inline|popover)$/);
    await expect(summary.getByRole("region", { name: "子智能体摘要" })).toContainText("2 运行中");
    await capture(app, page, "01-real-start-main-and-summary");
    const disclosure = summary.getByRole("region", { name: "子智能体摘要" }).locator(".mc-chat-context-section-title");
    await disclosure.click();
    await expect(disclosure).toHaveAttribute("aria-expanded", "false");
    await disclosure.click();
    await expect(disclosure).toHaveAttribute("aria-expanded", "true");
    await summary.locator(".mc-chat-context-agent-summary").click();
    await expect(page.locator("#right-panel-subagents")).toBeVisible();
    await expect(summary).toHaveCount(0);
    await expect(page.getByRole("button", { name: "切换摘要", exact: true })).toHaveAttribute("aria-pressed", "false");
    await expect(page.locator(".subagents-tab")).toBeVisible();
    await expect(page.locator(".subagents-row").first()).toBeVisible();
    await expect(page.locator(".subagents-row")).toHaveCount(2);
    await capture(app, page, "02-real-running-list");
    const activeWorker = live[0];
    await page.getByRole("button", { name: `打开子智能体任务：${activeWorker.displayName || activeWorker.objective}`, exact: true }).click();
    await expect(page.locator(".subagents-detail")).toBeVisible();
    await expect(page.locator(".subagents-context")).not.toContainText("运行中");
    await page.getByRole("button", { name: "返回子代理列表", exact: true }).click();
    await expect(page.locator(".subagents-row").first()).toBeVisible();
    provider.releaseChildren();
    await expect.poll(() => page.evaluate(() => (window as any).__zustandStore.getState().messages.some((message: any) => message.role === "assistant" && message.content.includes("CONTROLLED_MAIN_FINAL"))), { timeout: 60_000 }).toBe(true);
    await expect.poll(() => incoming.some((event) => event.type === "subagent.done" && event.result?.content?.includes("CONTROLLED_FOLLOWUP_FINAL")), { timeout: 60_000 }).toBe(true);
    await expect.poll(() => page.evaluate(() => (window as any).__zustandStore.getState().isStreaming), { timeout: 60_000 }).toBe(false);
    const finished = await readAgents(page);
    expect(finished).toHaveLength(2);
    expect(finished.every((agent) => agent.status === "done")).toBe(true);
    expect(finished.some((agent) => agent.mailboxEpoch === 2)).toBe(true);
    const workerA = finished.find((agent) => agent.mailboxEpoch === 2)!;
    await page.getByRole("button", { name: `打开子智能体任务：${workerA.displayName || workerA.objective}`, exact: true }).click();
    await expect(page.locator("#right-panel-subagents")).toBeVisible();
    await expect(page.locator(".subagents-detail")).toBeVisible();
    await expect(page.locator(".subagents-detail")).toContainText("CONTROLLED_FOLLOWUP_FINAL", { timeout: 30_000 });
    const processRegions = page.locator(".subagents-detail").getByRole("region", { name: "Agent 处理进度", exact: true });
    await expect(processRegions).toHaveCount(2);
    for (let turn = 0; turn < 2; turn += 1) {
      const disclosure = processRegions.nth(turn).locator("button[aria-expanded]").first();
      if (await disclosure.getAttribute("aria-expanded") === "false") await disclosure.click();
      await expect(disclosure).toHaveAttribute("aria-expanded", "true");
    }
    const reports = ["CONTROLLED_CHILD_A_FINAL: CONTROLLED_FACT_A=alpha", "CONTROLLED_FOLLOWUP_FINAL: CONTROLLED_FACT_A=alpha"];
    for (const report of reports) await expect(page.locator(".subagents-detail")).toContainText(report);
    const parentReceipts = provider.requests.findLast(request => request.route === "parent")!.toolReceipts;
    const parentWaits = parentReceipts.filter((receipt: Fact) => ["controlled-parent-2", "controlled-parent-5"].includes(receipt.id));
    expect(parentWaits.map((receipt: Fact) => JSON.parse(receipt.content))).toEqual(reports.map(completed => ({
      status: { [workerA.id]: { completed } }, timed_out: false,
    })));
    const submission = parentReceipts.find((receipt: Fact) => receipt.id === "controlled-parent-4");
    expect(JSON.parse(submission.content).submission_id).toBeTruthy();
    await expectBackgroundAgentDetail(page);
    const completedWorker = incoming.findLast((event) => event.type === "subagent.done" && event.subagent_id === workerA.id)!;
    const childRecords = completedWorker.transcript_snapshot.messages.flatMap((message: Fact) => message.blocks ?? [])
      .filter((block: Fact) => block.type === "tool_call").map((block: Fact) => block.record);
    const childReads = childRecords.filter((record: Fact) => record.name === "exec_command");
    expect(childReads).toHaveLength(2);
    for (const record of childReads) {
      expect(record.status).toBe("success");
      expect(record.args.cmd).toContain("fact-a.txt");
      expect([record.summary, record.stdoutPreview, record.outputPreview].join("\n")).toContain("CONTROLLED_FACT_A=alpha");
    }
    await capture(app, page, "03-real-child-transcript-and-followup");
    verdicts.push({ scenario: "two children and parent send/follow-up", passed: true, agents: finished });
    await page.getByRole("button", { name: "返回子代理列表" }).click();
    const refusalStart = incoming.length;
    // V1 accepts a message OR structured items. Invalid input must fail before reserving a child.
    await sendPrompt(page, "CONTROLLED_PREFLIGHT_REJECT: Send mutually exclusive message and items.", "CONTROLLED_REJECT_FINAL");
    const refusalEvents = incoming.slice(refusalStart);
    const refused = refusalEvents.find(event => event.type === "tool_result" && event.id === "controlled-reject-parent-0")!;
    expect(refused).toBeTruthy();
    expect(refused.status).toBe("failed");
    expect(JSON.stringify(refused)).toContain("Provide either message or items");
    expect(refusalEvents.some(event => event.type === "subagent.start" || event.type === "subagent.done")).toBe(false);
    expect(provider.requests.some(request => request.route === "unexpected-child")).toBe(false);
    expect((await readAgents(page)).map(agent => agent.id)).toEqual(finished.map(agent => agent.id));
    await capture(app, page, "04-real-preflight-refusal");
    verdicts.push({ scenario: "V1 rejects mutually exclusive input before publishing a child", passed: true, terminal: refused });
    const failureStart = incoming.length;
    await sendPrompt(page, "CONTROLLED_FAILURE_PARENT: Delegate the loopback Provider error scenario.", "CONTROLLED_FAILURE_FINAL");
    const failureEvents = incoming.slice(failureStart);
    const failed = failureEvents.find((event) => event.type === "subagent.done" && event.record?.prompt_summary === "Provider failure")!;
    expect(failed).toBeTruthy();
    expect(failed.status).toBe("failed");
    expect(failed.termination_reason).toBe("api_error");
    expect(failed.record.started_at).toBeGreaterThan(0);
    expect(failureEvents.some((event) => event.type === "subagent.start" && event.subagent_id === failed.subagent_id)).toBe(true);
    expect(provider.requests.filter((request) => request.route === "provider-failure")).toHaveLength(1);
    expect(provider.requests.some((request) => request.route === "unexpected-child")).toBe(false);
    expect(failed.result.status).toBe("failed");
    expect(failed.result.terminal_reason).toBe("api_error");
    expect(failed.result.error).toContain("HTTP 400");
    expect(failed.result.error).toContain("CONTROLLED_PROVIDER_ERROR");
    const providerFailure = failed.transcript_snapshot.messages.findLast((message: Fact) => message.role === "assistant")!;
    expect(providerFailure).toMatchObject({ is_streaming: false, terminal_status: "failed", termination_reason: "api_error", failure_recoverable: true });
    expect(providerFailure.content).toBe("");
    expect(providerFailure.failure_message).toContain("HTTP 400");
    expect(providerFailure.failure_message).toContain("CONTROLLED_PROVIDER_ERROR");
    const failedAgent = (await readAgents(page)).find((agent) => agent.id === failed.subagent_id)!;
    await openAgentRecord(page, failedAgent.displayName || failedAgent.objective);
    const failureNotice = page.locator(".subagents-detail .subagents-transcript .error-cell-notice");
    await expect(failureNotice).toBeVisible();
    await expect(failureNotice).toContainText(providerFailure.failure_message);
    await expect(page.locator(".subagents-detail [role=alert]")).toHaveCount(1);
    await capture(app, page, "05-real-provider-failure");
    verdicts.push({ scenario: "real HTTP 400 from local Provider", passed: true, terminal: failed });
    const beforeRestart = await readAgents(page);
    const conversationId = await page.evaluate(() => (window as any).__zustandStore.getState().conversationId);
    await app.close();
    app = undefined;
    app = await launch(profile, providerUrl, true);
    page = await app.firstWindow();
    await isolateQaWindow(app, page);
    await expect.poll(() => page.evaluate(() => Boolean((window as any).__zustandStore?.getState().isConnected)), { timeout: 60_000 }).toBe(true);
    await attachWireEvidence(page, incoming, outgoing);
    await expect.poll(() => page.evaluate(() => (window as any).__zustandStore.getState().conversationId), { timeout: 30_000 }).toBe(conversationId);
    await expect.poll(async () => (await readAgents(page)).length, { timeout: 30_000 }).toBe(3);
    const afterRestart = await readAgents(page);
    const facts = (agents: Fact[]) => agents.map(({ id, status, agentPath, mailboxEpoch, displayName, startedAt, completedAt, model }) => ({ id, status, agentPath, mailboxEpoch, displayName, startedAt, completedAt, model })).sort((a, b) => a.id.localeCompare(b.id));
    expect(facts(afterRestart)).toEqual(facts(beforeRestart));
    const restoredSummary = page.locator("#thread-summary-panel");
    if (!await restoredSummary.isVisible()) await page.getByRole("button", { name: "切换摘要", exact: true }).click();
    await expect(restoredSummary).toBeVisible();
    const restoredDisclosure = restoredSummary.locator('[aria-label="子智能体摘要"] .mc-chat-context-section-title');
    if (await restoredDisclosure.getAttribute("aria-expanded") === "false") await restoredDisclosure.click();
    await restoredSummary.locator(".mc-chat-context-agent-summary").click();
    await expect(page.locator("#right-panel-subagents")).toBeVisible();
    await expect(page.locator(".subagents-tab")).toBeVisible();
    await expect(page.locator(".subagents-row").first()).toBeVisible();
    await expect(page.locator(".subagents-tab")).toContainText("活跃 · 0");
    await capture(app, page, "06-real-restored-terminal-list");
    await openAgentRecord(page, failedAgent.displayName || failedAgent.objective);
    const restoredFailureNotice = page.locator(".subagents-detail .subagents-transcript .error-cell-notice");
    await expect(restoredFailureNotice).toHaveCount(1, { timeout: 30_000 });
    await expect(restoredFailureNotice).toContainText(providerFailure.failure_message);
    await expect(page.locator(".subagents-detail [role=alert]")).toHaveCount(1);
    await page.getByRole("button", { name: "返回子代理列表", exact: true }).click();
    const restoredTranscriptStart = incoming.length;
    await page.getByRole("button", { name: `打开子智能体任务：${workerA.displayName || workerA.objective}`, exact: true }).click();
    await expect(page.locator(".subagents-detail")).toContainText("CONTROLLED_FOLLOWUP_FINAL", { timeout: 30_000 });
    await expect(page.locator(".subagents-detail")).toBeVisible();
    await expectBackgroundAgentDetail(page);
    await expect.poll(() => incoming.slice(restoredTranscriptStart).some(event => event.type === "command.result"
      && event.command === "subagent.transcript" && event.data.subagent_id === workerA.id)).toBe(true);
    const restoredTranscript = incoming.slice(restoredTranscriptStart).findLast(event => event.type === "command.result"
      && event.command === "subagent.transcript" && event.data.subagent_id === workerA.id)!;
    expect(restoredTranscript.level).toBe("info");
    const restoredReads = restoredTranscript.data.messages.flatMap((message: Fact) => message.blocks ?? [])
      .filter((block: Fact) => block.type === "tool_call" && block.record.name === "exec_command")
      .map((block: Fact) => block.record);
    const readFact = (record: Fact) => ({ id: record.id, cmd: record.args.cmd, status: record.status, summary: record.summary });
    expect(restoredReads.map(readFact)).toEqual(childReads.map(readFact));
    const restoredProcess = page.locator(".subagents-detail").getByRole("region", { name: "Agent 处理进度", exact: true });
    await expect(restoredProcess).toHaveCount(2);
    for (let turn = 0; turn < 2; turn++) {
      const disclosure = restoredProcess.nth(turn).locator("button[aria-expanded]").first();
      if (await disclosure.getAttribute("aria-expanded") === "false") await disclosure.click();
    }
    for (const report of reports) await expect(page.locator(".subagents-detail")).toContainText(report);
    await capture(app, page, "07-real-restored-child-detail");
    verdicts.push({ scenario: "desktop/backend restart with durable journal and UI state", passed: true, before: beforeRestart, after: afterRestart });
    expect(provider.failures).toEqual([]);
    // A real project was registered by the workspace lifecycle. Open its
    // ordinary new-chat action; do not seed recent projects for screenshots.
    await expect.poll(() => page.evaluate((root) => (window as any).__zustandStore.getState().recentWorkspaces.some((project: any) => project.path.replaceAll("\\", "/").toLowerCase() === root.replaceAll("\\", "/").toLowerCase()), workspace), { timeout: 30_000 }).toBe(true);
    const newTask = page.getByRole("button", { name: "在 workspace 中开始新聊天", exact: true });
    await newTask.locator("xpath=ancestor::*[contains(@class, 'mc-workspace-group-header')]").hover();
    await newTask.focus();
    await expect(newTask).toBeFocused();
    await expect.poll(() => newTask.evaluate(element => {
      const style = getComputedStyle(element.closest(".mc-workspace-actions")!);
      return { opacity: style.opacity, pointerEvents: style.pointerEvents };
    })).toEqual({ opacity: "1", pointerEvents: "auto" });
    await newTask.click();
    await expect.poll(() => page.evaluate(() => (window as any).__zustandStore.getState().conversationId), { timeout: 30_000 }).not.toBe(conversationId);
    await expect(page.locator(".composer-input-region").getByRole("textbox", { name: "消息输入", exact: true })).toBeVisible();
    await page.getByRole("button", { name: "选择项目", exact: true }).click();
    const projectPicker = page.getByRole("dialog", { name: "选择项目", exact: true });
    await expect(projectPicker).toBeVisible();
    await expect(projectPicker.getByRole("option", { name: "workspace", exact: true }).locator(".composer-project-selected")).toBeVisible();
    await capture(app, page, "08-real-project-new-chat-picker");
    verdicts.push({ scenario: "registered real project in new-chat picker", passed: true, workspace });
  } finally {
    provider.releaseChildren();
    if (app) await app.close();
    await provider.close();
    await writeFile(path.join(evidenceRoot, "controlled-evidence.json"), JSON.stringify({ environment: "CONTROLLED V1: deterministic loopback Provider, production frontend, real MiniCode desktop/backend/harness; no external Provider or V2 claim", testRoot, profile, fixtureRoot, workspace,
      gitProbe: { exitCode: gitProbe.status, stdout: gitProbe.stdout, stderr: gitProbe.stderr },
      verdicts, providerRequests: provider.requests, fixtureFailures: provider.failures, outgoingCommands: outgoing, incomingEvents: incoming }, null, 2));
  }
});

test("CONTROLLED V2: real waiting survives renderer reload and desktop restart without wait rows", async () => {
  test.setTimeout(180_000);
  const testRoot = await mkdtemp(path.join(tmpdir(), "minicode-controlled-wait-"));
  const profile = path.join(testRoot, "profile"), data = path.join(profile, "data");
  const fixtureRoot = await workspaceFixtureRoot("minicode-controlled-wait-");
  const workspace = path.join(fixtureRoot, "workspace");
  const evidence = path.join(evidenceRoot, "v2-wait");
  await mkdir(data, { recursive: true });
  await mkdir(path.join(profile, "config"), { recursive: true });
  await mkdir(workspace, { recursive: true });
  await mkdir(evidence, { recursive: true });
  await writeFile(path.join(workspace, "fact-a.txt"), "CONTROLLED_FACT_A=alpha\n");
  await writeFile(path.join(data, "active_workspace.json"), JSON.stringify({ root: workspace }));
  await writeFile(path.join(data, "trusted_workspaces.json"), JSON.stringify({ version: 1, roots: [workspace] }));
  await writeFile(path.join(profile, "desktop-preferences.json"), JSON.stringify({ localeOverride: "zh-CN", confirmBeforeClose: "never",
    turnCompletionNotifications: "never", permissionNotifications: false, questionNotifications: false }));
  await writeFile(path.join(profile, "settings.json"), JSON.stringify({ agent: { code_mode_only: false, max_iterations: 12 },
    features: { memories: false, multi_agent_v2: { enabled: true, min_wait_timeout_ms: 0,
      default_wait_timeout_ms: 100, max_wait_timeout_ms: 30000 } } }));
  const provider = new ControlledProvider("v2"), incoming: Fact[] = [], outgoing: Fact[] = [], verdicts: Fact[] = [];
  const providerUrl = await provider.start();
  let app: ElectronApplication | undefined;
  const waitRecords = (page: Page) => page.evaluate(() => (window as any).__zustandStore.getState().messages
    .flatMap((message: Fact) => message.blocks ?? []).filter((block: Fact) => block.type === "tool_call" && block.record.name === "wait_agent")
    .map((block: Fact) => block.record));
  const assertNoWaitRows = async (page: Page) => {
    for (const toggle of await page.getByRole("region", { name: "Agent 处理进度", exact: true })
      .locator("button[aria-expanded]").all()) {
      if (await toggle.getAttribute("aria-expanded") === "false") await toggle.click();
    }
    await expect(page.getByText(/^(Wait for agents|等待子智能体|正在等待子智能体)$/)).toHaveCount(0);
    await expect(page.getByText('"timed_out"', { exact: false })).toHaveCount(0);
  };
  try {
    app = await launch(profile, providerUrl, true);
    let page = await app.firstWindow();
    await isolateQaWindow(app, page);
    expect(page.url()).toBe(pathToFileURL(frontendFile(process.env.MINICODE_CONTROLLED_FRONTEND_FILE)).href);
    expect(await app.evaluate(({ app }) => app.getPath("userData"))).toBe(profile);
    await expect.poll(() => page.evaluate(() => Boolean((window as any).__zustandStore?.getState().isConnected)), { timeout: 60_000 }).toBe(true);
    await attachWireEvidence(page, incoming, outgoing);
    await page.evaluate(async root => {
      const store = (window as any).__zustandStore;
      store.getState().setWorkingDirectory(root);
      await store.getState().createConversation({ bindWorkspace: true, workspaceRoot: root, appMode: "cowork" });
      store.getState().setPermissionMode("bypass");
    }, workspace);
    const composer = page.locator(".composer-input-region").getByRole("textbox", { name: "消息输入", exact: true });
    await composer.fill("CONTROLLED_WAIT_PARENT: Wait for the actual child to read its file and return the result.");
    await composer.press("Enter");
    await expect.poll(() => provider.gates.has("wait-child"), { timeout: 45_000 }).toBe(true);
    await expect.poll(async () => (await waitRecords(page)).length, { timeout: 30_000 }).toBe(5);
    await expect.poll(async () => (await waitRecords(page)).at(-1)?.status).toBe("running");
    expect((await readAgents(page)).filter(agent => agent.status === "running")).toHaveLength(1);
    await expect(page.locator(".collaboration-delegated-start")).toHaveCount(1);
    await assertNoWaitRows(page);
    const conversation = await page.evaluate(() => (window as any).__zustandStore.getState().conversationId);
    const beforeReload = await waitRecords(page);
    expect(beforeReload.slice(0, 4).every((record: Fact) => record.status === "success")).toBe(true);
    // Electron resumes its own unload after committing drafts; CDP must not dismiss that native intent.
    const observeUnload = (dialog: Dialog) => { expect(dialog.type()).toBe("beforeunload"); };
    page.once("dialog", observeUnload);
    await page.reload();
    page.off("dialog", observeUnload);
    await expect.poll(() => page.evaluate(() => Boolean((window as any).__zustandStore?.getState().isConnected)), { timeout: 60_000 }).toBe(true);
    await expect.poll(() => page.evaluate(() => (window as any).__zustandStore.getState().conversationId)).toBe(conversation);
    await expect.poll(async () => (await waitRecords(page)).length).toBe(5);
    await expect.poll(async () => (await waitRecords(page)).at(-1)?.status).toBe("running");
    await assertNoWaitRows(page);
    expect(provider.counts.get("wait-parent")).toBe(6);
    verdicts.push({ scenario: "five real waits, no rows, same running turn after renderer reload", passed: true });
    provider.releaseChildren();
    await expect(page.getByText("CONTROLLED_WAIT_PARENT_FINAL", { exact: true })).toBeVisible({ timeout: 60_000 });
    await expect.poll(() => page.evaluate(() => (window as any).__zustandStore.getState().isStreaming)).toBe(false);
    const finished = await waitRecords(page);
    expect(finished).toHaveLength(5);
    expect(finished.every((record: Fact) => record.status === "success")).toBe(true);
    const parentRequest = provider.requests.findLast(request => request.route === "wait-parent")!;
    const decodeReceipt = (receipt: Fact) => JSON.parse(receipt.content) as Fact;
    const receipts = parentRequest.toolReceipts.filter((receipt: Fact) => receipt.id?.startsWith("controlled-wait-parent-")
      && receipt.id !== "controlled-wait-parent-0").map(decodeReceipt);
    const spawnReceipt = parentRequest.toolReceipts.find((receipt: Fact) => receipt.id === "controlled-wait-parent-0")!;
    expect(decodeReceipt(spawnReceipt)).toEqual({ task_name: "/root/wait_audit" });
    expect(receipts).toHaveLength(5);
    expect(receipts.some((receipt: Fact) => receipt.timed_out === true)).toBe(true);
    expect(receipts.slice(0, 4)).toEqual(Array.from({ length: 4 }, () => ({ message: "Wait timed out.", timed_out: true })));
    expect(receipts.at(-1)).toEqual({ message: "Wait completed.", timed_out: false });
    const [child] = await readAgents(page);
    expect(child.status).toBe("done");
    await assertNoWaitRows(page);
    const childStart = incoming.find(event => event.type === "subagent.start" && event.subagent_id === child.id)!;
    expect(childStart.agent_path).toBe(`${childStart.parent_run_id}/wait_audit`);
    expect(child).toMatchObject({ displayName: "wait_audit", agentPath: childStart.agent_path, mailboxEpoch: childStart.mailbox_epoch });
    // The transcript uses the display label while the receipt retains the canonical wait_audit name.
    const delegated = page.locator('.collaboration-delegated[data-action="delegated"]').getByRole("button", { name: "打开子智能体 Wait audit", exact: true });
    await expect(delegated).toBeVisible();
    await delegated.click();
    await expect.poll(() => page.evaluate(() => (window as any).__zustandStore.getState().focusedSubagentId)).toBe(child.id);
    await expect(page.locator(".subagents-detail")).toContainText("CONTROLLED_WAIT_CHILD_FINAL: CONTROLLED_FACT_A=alpha");
    await assertNoWaitRows(page);
    await capture(app, page, "09-v2-real-wait-child-result");
    verdicts.push({ scenario: "real timeout and completion receipts consumed by provider, child file result visible", passed: true });
    await app.close();
    app = undefined;
    app = await launch(profile, providerUrl, true);
    page = await app.firstWindow();
    await isolateQaWindow(app, page);
    await expect.poll(() => page.evaluate(() => Boolean((window as any).__zustandStore?.getState().isConnected)), { timeout: 60_000 }).toBe(true);
    await expect.poll(() => page.evaluate(() => (window as any).__zustandStore.getState().conversationId)).toBe(conversation);
    await expect(page.getByText("CONTROLLED_WAIT_PARENT_FINAL", { exact: true })).toBeVisible();
    await expect.poll(async () => (await waitRecords(page)).length).toBe(5);
    expect((await waitRecords(page)).map((record: Fact) => ({ id: record.id, status: record.status })))
      .toEqual(finished.map((record: Fact) => ({ id: record.id, status: record.status })));
    expect(provider.counts.get("wait-parent")).toBe(7);
    await assertNoWaitRows(page);
    expect(provider.failures).toEqual([]);
    await capture(app, page, "10-v2-restored-no-wait-rows");
    verdicts.push({ scenario: "desktop/backend cold restart preserves all wait receipts without re-sampling or rows", passed: true });
  } finally {
    provider.releaseChildren();
    if (app) await app.close();
    await provider.close();
    await writeFile(path.join(evidence, "controlled-evidence.json"), JSON.stringify({
      environment: "CONTROLLED V2: loopback Provider, real production desktop/backend/harness, no seeded message/agent state",
      testRoot, verdicts, providerRequests: provider.requests, fixtureFailures: provider.failures,
      incomingEvents: incoming, outgoingCommands: outgoing,
    }, null, 2));
  }
});

test("CONTROLLED V2: child reports reach the parent before and after follow-up and survive restart", async () => {
  test.setTimeout(180_000);
  const testRoot = await mkdtemp(path.join(tmpdir(), "minicode-controlled-mail-"));
  const profile = path.join(testRoot, "profile"), data = path.join(profile, "data");
  const fixtureRoot = await workspaceFixtureRoot("minicode-controlled-mail-");
  const workspace = path.join(fixtureRoot, "workspace");
  const evidence = path.join(evidenceRoot, "v2-mail");
  await mkdir(data, { recursive: true });
  await mkdir(path.join(profile, "config"), { recursive: true });
  await mkdir(workspace, { recursive: true });
  await mkdir(evidence, { recursive: true });
  await writeFile(path.join(workspace, "fact-a.txt"), "CONTROLLED_FACT_A=alpha\n");
  await writeFile(path.join(data, "active_workspace.json"), JSON.stringify({ root: workspace }));
  await writeFile(path.join(data, "trusted_workspaces.json"), JSON.stringify({ version: 1, roots: [workspace] }));
  await writeFile(path.join(profile, "desktop-preferences.json"), JSON.stringify({ localeOverride: "zh-CN", confirmBeforeClose: "never",
    turnCompletionNotifications: "never", permissionNotifications: false, questionNotifications: false }));
  await writeFile(path.join(workspace, "fact-b.txt"), "CONTROLLED_FACT_B=beta\n");
  const provider = new ControlledProvider("v2-mail"), incoming: Fact[] = [], outgoing: Fact[] = [], verdicts: Fact[] = [];
  const providerUrl = await provider.start();
  let app: ElectronApplication | undefined;
  const sends = (messages: Fact[]) => messages.flatMap(message => message.blocks ?? [])
    .filter(block => block.type === "tool_call" && block.record.name === "send_message")
    .map(({ record }) => ({ id: record.id, target: record.args.target, message: record.args.message,
      status: record.status, recipientId: record.recipientId }));
  const checkTranscript = async (page: Page) => {
    const processRegions = page.locator(".subagents-detail").getByRole("region", { name: "Agent 处理进度", exact: true });
    await expect(processRegions).toHaveCount(2);
    for (let turn = 0; turn < 2; turn += 1) {
      const disclosure = processRegions.nth(turn).locator("button[aria-expanded]").first();
      if (await disclosure.getAttribute("aria-expanded") === "false") await disclosure.click();
      await expect(disclosure).toHaveAttribute("aria-expanded", "true");
    }
    await expect(page.locator(".subagents-detail").getByText("已向父代理发送消息", { exact: true })).toHaveCount(2);
    for (const round of ["A", "B"]) await expect(page.locator(".subagents-detail")).toContainText(`CONTROLLED_MAIL_DONE_${round}`);
  };
  try {
    await writeFile(path.join(profile, "settings.json"), JSON.stringify({ agent: { code_mode_only: false, max_iterations: 12 },
      features: { memories: false, multi_agent_v2: { enabled: true, min_wait_timeout_ms: 0,
        default_wait_timeout_ms: 100, max_wait_timeout_ms: 30000 } },
      llm: { provider: "custom", custom: { base_url: providerUrl, api_key: "controlled-loopback-key", model: fixtureModel,
        wire_api: "chat", available_models: [fixtureModel], model_metadata: { [fixtureModel]: { multi_agent_version: "v2" } } } } }));
    app = await launch(profile, providerUrl, true);
    let page = await app.firstWindow();
    await isolateQaWindow(app, page);
    expect(page.url()).toBe(pathToFileURL(frontendFile(process.env.MINICODE_CONTROLLED_FRONTEND_FILE)).href);
    expect(await app.evaluate(({ app }) => app.getPath("userData"))).toBe(profile);
    await expect.poll(() => page.evaluate(() => Boolean((window as any).__zustandStore?.getState().isConnected)), { timeout: 60_000 }).toBe(true);
    await attachWireEvidence(page, incoming, outgoing);
    await page.evaluate(async root => {
      const store = (window as any).__zustandStore;
      store.getState().setWorkingDirectory(root);
      await store.getState().createConversation({ bindWorkspace: true, workspaceRoot: root, appMode: "cowork" });
      store.getState().setPermissionMode("bypass");
    }, workspace);
    const conversation = await page.evaluate(() => (window as any).__zustandStore.getState().conversationId);
    const reports = ["CONTROLLED_FACT_A=alpha", "CONTROLLED_FACT_B=beta"];
    await sendPrompt(page, "CONTROLLED_MAIL_PARENT_A: Ask a child to read fact-a.txt and report back.", `CONTROLLED_PARENT_RECEIVED_A: ${reports[0]}`);
    await expect.poll(async () => (await readAgents(page))[0]?.status).toBe("done");
    const [child] = await readAgents(page);
    await sendPrompt(page, "CONTROLLED_MAIL_PARENT_B: Ask the same child to read fact-b.txt and report back.", `CONTROLLED_PARENT_RECEIVED_B: ${reports[1]}`);
    await expect.poll(async () => (await readAgents(page))[0]?.status).toBe("done");
    expect(await readAgents(page)).toEqual([expect.objectContaining({ id: child.id, agentPath: child.agentPath })]);
    const finished = incoming.filter(event => event.type === "subagent.done" && event.subagent_id === child.id);
    expect(finished).toHaveLength(2);
    const sent = sends(finished[1].transcript_snapshot.messages);
    expect(sent).toEqual(reports.map((value, index) => ({ id: expect.any(String), target: "/root", status: "success",
      recipientId: "parent", message: `CONTROLLED_REPORT_${index ? "B" : "A"}: ${value}` })));
    expect(sent[0].id).not.toBe(sent[1].id);
    await openAgentRecord(page, "Mail audit");
    await checkTranscript(page);
    await capture(app, page, "13-v2-child-mail-live");
    const calls = provider.requests.length;
    verdicts.push({ scenario: "two distinct file results delivered from the same child to the actual root provider", passed: true });
    await app.close();
    app = undefined;
    app = await launch(profile, providerUrl, true);
    page = await app.firstWindow();
    await isolateQaWindow(app, page);
    await expect.poll(() => page.evaluate(() => Boolean((window as any).__zustandStore?.getState().isConnected)), { timeout: 60_000 }).toBe(true);
    await expect.poll(() => page.evaluate(() => (window as any).__zustandStore.getState().conversationId)).toBe(conversation);
    await attachWireEvidence(page, incoming, outgoing);
    const restoredTranscriptStart = incoming.length;
    await openAgentRecord(page, "Mail audit");
    await checkTranscript(page);
    const transcript = incoming.slice(restoredTranscriptStart).findLast(event => event.type === "command.result"
      && event.command === "subagent.transcript" && event.data.subagent_id === child.id)!;
    expect(transcript.level).toBe("info");
    expect(sends(transcript.data.messages)).toEqual(sent);
    expect(provider.requests).toHaveLength(calls);
    expect(provider.failures).toEqual([]);
    await capture(app, page, "14-v2-child-mail-restored");
    verdicts.push({ scenario: "restart preserves both child message receipts and original ids without re-sampling", passed: true });
  } finally {
    provider.releaseChildren();
    if (app) await app.close();
    await provider.close();
    await writeFile(path.join(evidence, "controlled-evidence.json"), JSON.stringify({
      environment: "CONTROLLED V2: loopback Provider, real production desktop/backend/harness, no seeded message/agent state",
      testRoot, verdicts, providerRequests: provider.requests, fixtureFailures: provider.failures,
      incomingEvents: incoming, outgoingCommands: outgoing,
    }, null, 2));
  }
});

test("CONTROLLED V2: real wait error remains readable after desktop restart", async () => {
  test.setTimeout(180_000);
  const testRoot = await mkdtemp(path.join(tmpdir(), "minicode-controlled-wait-error-"));
  const profile = path.join(testRoot, "profile"), data = path.join(profile, "data");
  const fixtureRoot = await workspaceFixtureRoot("minicode-controlled-wait-error-");
  const workspace = path.join(fixtureRoot, "workspace"), evidence = path.join(evidenceRoot, "v2-wait-error");
  await mkdir(data, { recursive: true });
  await mkdir(path.join(profile, "config"), { recursive: true });
  await mkdir(workspace, { recursive: true });
  await mkdir(evidence, { recursive: true });
  await writeFile(path.join(data, "active_workspace.json"), JSON.stringify({ root: workspace }));
  await writeFile(path.join(data, "trusted_workspaces.json"), JSON.stringify({ version: 1, roots: [workspace] }));
  await writeFile(path.join(profile, "desktop-preferences.json"), JSON.stringify({ localeOverride: "zh-CN", confirmBeforeClose: "never",
    turnCompletionNotifications: "never", permissionNotifications: false, questionNotifications: false }));
  await writeFile(path.join(profile, "settings.json"), JSON.stringify({ agent: { code_mode_only: false, max_iterations: 12 },
    features: { memories: false, multi_agent_v2: { enabled: true, min_wait_timeout_ms: 0,
      default_wait_timeout_ms: 100, max_wait_timeout_ms: 30000 } } }));
  const provider = new ControlledProvider("v2-error"), incoming: Fact[] = [], outgoing: Fact[] = [], verdicts: Fact[] = [];
  const providerUrl = await provider.start();
  let app: ElectronApplication | undefined;
  const waitRecord = (page: Page) => page.evaluate(() => (window as any).__zustandStore.getState().messages
    .flatMap((message: Fact) => message.blocks ?? []).find((block: Fact) => block.type === "tool_call" && block.record.name === "wait_agent")?.record);
  const showError = async (page: Page) => {
    const process = page.getByRole("region", { name: "Agent 处理进度", exact: true });
    const processToggle = page.getByRole("button", { name: "展开处理步骤" });
    if (await processToggle.isVisible()) await processToggle.click();
    await expect(process).toBeVisible();
    const activity = process.locator(".activity-cell").filter({ hasText: "等待子智能体" });
    await expect(activity).toHaveCount(1);
    const toggle = activity.getByRole("button", { name: "展开活动详情" });
    if (await toggle.isVisible()) await toggle.click();
    await expect(activity).toContainText("timeout_ms must be at most 30000");
  };
  try {
    app = await launch(profile, providerUrl, true);
    let page = await app.firstWindow();
    await isolateQaWindow(app, page);
    expect(await app.evaluate(({ app }) => app.getPath("userData"))).toBe(profile);
    await expect.poll(() => page.evaluate(() => Boolean((window as any).__zustandStore?.getState().isConnected)), { timeout: 60_000 }).toBe(true);
    await attachWireEvidence(page, incoming, outgoing);
    await page.evaluate(async root => {
      const store = (window as any).__zustandStore;
      store.getState().setWorkingDirectory(root);
      await store.getState().createConversation({ bindWorkspace: true, workspaceRoot: root, appMode: "cowork" });
      store.getState().setPermissionMode("bypass");
    }, workspace);
    await sendPrompt(page, "CONTROLLED_WAIT_ERROR_PARENT: Test the wait limit and report the actual result.", "CONTROLLED_WAIT_ERROR_FINAL");
    const conversation = await page.evaluate(() => (window as any).__zustandStore.getState().conversationId);
    const original = await waitRecord(page);
    expect(original).toMatchObject({ name: "wait_agent", status: "failed" });
    expect(JSON.stringify(original)).toContain("timeout_ms must be at most 30000");
    expect(incoming.some(event => event.type === "tool_result" && event.id === original.id && event.status === "failed")).toBe(true);
    await showError(page);
    await capture(app, page, "11-v2-wait-error-live");
    verdicts.push({ scenario: "real wait error visible in expandable process", passed: true });
    await app.close();
    app = await launch(profile, providerUrl, true);
    page = await app.firstWindow();
    await isolateQaWindow(app, page);
    await expect.poll(() => page.evaluate(() => Boolean((window as any).__zustandStore?.getState().isConnected)), { timeout: 60_000 }).toBe(true);
    await expect.poll(() => page.evaluate(() => (window as any).__zustandStore.getState().conversationId)).toBe(conversation);
    await expect(page.getByText("CONTROLLED_WAIT_ERROR_FINAL", { exact: true })).toBeVisible();
    await expect.poll(async () => (await waitRecord(page))?.status).toBe("failed");
    expect(JSON.stringify(await waitRecord(page))).toContain("timeout_ms must be at most 30000");
    await showError(page);
    await capture(app, page, "12-v2-wait-error-restored");
    expect(provider.counts.get("wait-error-parent")).toBe(2);
    expect(provider.failures).toEqual([]);
    verdicts.push({ scenario: "real wait error survives desktop/backend restart", passed: true });
  } finally {
    if (app) await app.close();
    await provider.close();
    await writeFile(path.join(evidence, "controlled-evidence.json"), JSON.stringify({
      environment: "CONTROLLED V2: real production desktop/backend/harness, loopback Provider",
      testRoot, verdicts, providerRequests: provider.requests, fixtureFailures: provider.failures,
      incomingEvents: incoming, outgoingCommands: outgoing,
    }, null, 2));
  }
});

test("CONTROLLED: queued follow-ups survive regeneration and desktop restart", async () => {
  test.setTimeout(180_000);
  const testRoot = await mkdtemp(path.join(tmpdir(), "minicode-controlled-regeneration-"));
  const profile = path.join(testRoot, "profile"), data = path.join(profile, "data");
  const fixtureRoot = await workspaceFixtureRoot("minicode-controlled-regeneration-");
  const workspace = path.join(fixtureRoot, "workspace"), evidence = path.join(evidenceRoot, "queue-regeneration");
  await mkdir(data, { recursive: true });
  await mkdir(path.join(profile, "config"), { recursive: true });
  await mkdir(workspace, { recursive: true });
  await mkdir(evidence, { recursive: true });
  await writeFile(path.join(data, "active_workspace.json"), JSON.stringify({ root: workspace }));
  await writeFile(path.join(data, "trusted_workspaces.json"), JSON.stringify({ version: 1, roots: [workspace] }));
  await writeFile(path.join(profile, "desktop-preferences.json"), JSON.stringify({ localeOverride: "zh-CN", confirmBeforeClose: "never",
    turnCompletionNotifications: "never", permissionNotifications: false, questionNotifications: false }));
  await writeFile(path.join(profile, "settings.json"), JSON.stringify({ agent: { code_mode_only: false, max_iterations: 12 },
    features: { memories: false, multi_agent: true } }));
  const provider = new ControlledProvider("queue-regen"), incoming: Fact[] = [], outgoing: Fact[] = [], verdicts: Fact[] = [];
  const providerUrl = await provider.start();
  let app: ElectronApplication | undefined;
  const queued = (page: Page) => page.evaluate(() => (window as any).__zustandStore.getState().messages
    .filter((message: Fact) => message.role === "user" && message.queueState === "queued")
    .sort((left: Fact, right: Fact) => left.queuePosition - right.queuePosition)
    .map((message: Fact) => ({ id: message.id, messageId: message.queueMessageId,
      content: message.content, position: message.queuePosition, paused: message.queuePaused,
      attachments: (message.attachmentRefs ?? []).map((item: Fact) => ({ id: item.id, name: item.name,
        kind: item.kind, mediaType: item.mediaType, artifactId: item.artifactId })) })));
  const expectedContents = ["CONTROLLED_QUEUE_FOLLOWUP_ONE", "CONTROLLED_QUEUE_FOLLOWUP_TWO"];
  try {
    app = await launch(profile, providerUrl, true);
    let page = await app.firstWindow();
    await isolateQaWindow(app, page);
    expect(await app.evaluate(({ app }) => app.getPath("userData"))).toBe(profile);
    await expect.poll(() => page.evaluate(() => Boolean((window as any).__zustandStore?.getState().isConnected)), { timeout: 60_000 }).toBe(true);
    await attachWireEvidence(page, incoming, outgoing);
    await page.evaluate(async root => {
      const store = (window as any).__zustandStore;
      store.getState().setWorkingDirectory(root);
      await store.getState().createConversation({ bindWorkspace: true, workspaceRoot: root, appMode: "chat" });
      store.getState().setPermissionMode("bypass");
    }, workspace);
    await sendPrompt(page, "CONTROLLED_QUEUE_FIRST: Produce the first answer.", "CONTROLLED_QUEUE_FIRST_FINAL");
    const composer = page.locator(".composer-input-region").getByRole("textbox", { name: "消息输入", exact: true });
    await composer.fill("CONTROLLED_QUEUE_BLOCK: Hold this turn while two follow-ups arrive.");
    await composer.press("Enter");
    await expect.poll(() => provider.gates.has("queue-block"), { timeout: 45_000 }).toBe(true);
    for (const content of expectedContents) {
      if (content === expectedContents[0]) {
        await pickComposerFiles(app, page, [path.join(repoRoot, "docs/assets/screenshot-chat.png")], path.join(evidenceRoot, `native-attachment-picker-${test.info().testId}.json`));
      }
      await composer.fill(content);
      await composer.press("Enter");
      await expect.poll(async () => (await queued(page)).some((item: Fact) => item.content === content)).toBe(true);
    }
    expect((await queued(page)).map((item: Fact) => item.content)).toEqual(expectedContents);
    expect((await queued(page))[0].attachments).toHaveLength(1);
    await expect.poll(() => page.locator(".queued-message-row img").first().evaluate((image: HTMLImageElement) => image.naturalWidth)).toBeGreaterThan(0);
    await composer.fill("CONTROLLED_UNSENT_DRAFT");
    await page.getByRole("button", { name: "停止", exact: true }).last().click();
    await expect.poll(() => page.evaluate(() => (window as any).__zustandStore.getState().isStreaming), { timeout: 60_000 }).toBe(false);
    await expect.poll(async () => (await queued(page)).every((item: Fact) => item.paused === true)).toBe(true);
    expect((await queued(page)).map((item: Fact) => item.content)).toEqual(expectedContents);
    const before = await queued(page);
    provider.releaseChildren();
    const conversation = await page.evaluate(() => (window as any).__zustandStore.getState().conversationId);
    const firstReply = page.locator(".assistant-cell-wrap").filter({ hasText: "CONTROLLED_QUEUE_FIRST_FINAL" });
    await firstReply.hover();
    await firstReply.getByRole("button", { name: "更多操作", exact: true }).click();
    await page.getByRole("menuitem", { name: "重新生成", exact: true }).click();
    await page.getByRole("dialog").getByRole("button", { name: "重新生成", exact: true }).click();
    await expect(page.getByText("CONTROLLED_QUEUE_REGENERATED", { exact: true })).toBeVisible({ timeout: 60_000 });
    await expect.poll(() => page.evaluate(() => (window as any).__zustandStore.getState().isStreaming)).toBe(false);
    expect(await queued(page)).toEqual(before);
    await expect(composer).toHaveText("CONTROLLED_UNSENT_DRAFT");
    await expect.poll(() => page.locator(".queued-message-row img").first().evaluate((image: HTMLImageElement) => image.naturalWidth)).toBeGreaterThan(0);
    expect(provider.requests.filter(request => request.route !== "auxiliary").map(request => request.route))
      .toEqual(["queue-first", "queue-block", "queue-first"]);
    verdicts.push({ scenario: "accepted follow-ups survive regeneration with FIFO and paused state", passed: true, queue: await queued(page) });
    await app.close();
    app = await launch(profile, providerUrl, true);
    page = await app.firstWindow();
    await isolateQaWindow(app, page);
    await expect.poll(() => page.evaluate(() => Boolean((window as any).__zustandStore?.getState().isConnected)), { timeout: 60_000 }).toBe(true);
    await expect.poll(() => page.evaluate(() => (window as any).__zustandStore.getState().conversationId)).toBe(conversation);
    await expect.poll(async () => (await queued(page)).map((item: Fact) => item.content)).toEqual(expectedContents);
    expect(await queued(page)).toEqual(before);
    await expect(page.locator(".composer-input-region").getByRole("textbox", { name: "消息输入", exact: true })).toHaveText("CONTROLLED_UNSENT_DRAFT");
    await expect(page.locator(".queued-message-row")).toHaveCount(2);
    await expect.poll(() => page.locator(".queued-message-row img").first().evaluate((image: HTMLImageElement) => image.naturalWidth)).toBeGreaterThan(0);
    expect(provider.failures).toEqual([]);
    verdicts.push({ scenario: "desktop/backend restart preserves queued follow-ups", passed: true, queue: await queued(page) });
  } finally {
    provider.releaseChildren();
    if (app) await app.close();
    await provider.close();
    await writeFile(path.join(evidence, "controlled-evidence.json"), JSON.stringify({
      environment: "CONTROLLED: real production desktop/backend/harness, loopback Provider",
      testRoot, verdicts, providerRequests: provider.requests, fixtureFailures: provider.failures,
      incomingEvents: incoming, outgoingCommands: outgoing,
    }, null, 2));
  }
});

test("CONTROLLED: Escape closes a narrow queued attachment preview without interrupting the active turn", async () => {
  test.setTimeout(120_000);
  const testRoot = await mkdtemp(path.join(tmpdir(), "minicode-preview-escape-"));
  const profile = path.join(testRoot, "profile"), data = path.join(profile, "data");
  const fixtureRoot = await workspaceFixtureRoot("minicode-preview-escape-");
  const workspace = path.join(fixtureRoot, "workspace"), evidence = path.join(evidenceRoot, "preview-escape");
  await mkdir(data, { recursive: true });
  await mkdir(path.join(profile, "config"), { recursive: true });
  await mkdir(workspace, { recursive: true });
  await mkdir(evidence, { recursive: true });
  await writeFile(path.join(data, "active_workspace.json"), JSON.stringify({ root: workspace }));
  await writeFile(path.join(data, "trusted_workspaces.json"), JSON.stringify({ version: 1, roots: [workspace] }));
  await writeFile(path.join(profile, "desktop-preferences.json"), JSON.stringify({ localeOverride: "zh-CN", confirmBeforeClose: "never",
    turnCompletionNotifications: "never", permissionNotifications: false, questionNotifications: false }));
  await writeFile(path.join(profile, "settings.json"), JSON.stringify({ agent: { code_mode_only: false, max_iterations: 12 },
    features: { memories: false, multi_agent: true } }));
  const provider = new ControlledProvider("queue-regen"), incoming: Fact[] = [], outgoing: Fact[] = [], observations: Fact[] = [];
  const providerUrl = await provider.start();
  let app: ElectronApplication | undefined;
  const observe = (page: Page) => page.evaluate(() => {
    const state = (window as any).__zustandStore.getState();
    const active = document.activeElement as HTMLElement | null;
    const drawer = document.querySelector<HTMLElement>('[role="dialog"][aria-label="右侧面板"]');
    return { width: innerWidth, streaming: state.isStreaming, compactPanel: state.compactPanel,
      activeRole: active?.getAttribute("role"), activeLabel: active?.getAttribute("aria-label"), activeClass: active?.className,
      drawerVisible: Boolean(drawer && !drawer.closest("[hidden]") && getComputedStyle(drawer).visibility !== "hidden") };
  });
  try {
    app = await launch(profile, providerUrl, true);
    const page = await app.firstWindow();
    await isolateQaWindow(app, page);
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(1600, 900));
    await expect.poll(() => page.evaluate(() => Boolean((window as any).__zustandStore?.getState().isConnected)), { timeout: 60_000 }).toBe(true);
    await attachWireEvidence(page, incoming, outgoing);
    await page.evaluate(async root => {
      const store = (window as any).__zustandStore;
      store.getState().setWorkingDirectory(root);
      await store.getState().createConversation({ bindWorkspace: true, workspaceRoot: root, appMode: "cowork" });
      store.getState().setPermissionMode("bypass");
    }, workspace);
    const composer = page.locator(".composer-input-region").getByRole("textbox", { name: "消息输入", exact: true });
    await composer.fill("CONTROLLED_QUEUE_BLOCK: Hold the actual turn while its attachment preview opens.");
    await composer.press("Enter");
    await expect.poll(() => provider.gates.has("queue-block"), { timeout: 45_000 }).toBe(true);
    await pickComposerFiles(app, page, [path.join(repoRoot, "docs/assets/screenshot-chat.png")], path.join(evidenceRoot, `native-attachment-picker-${test.info().testId}.json`));
    await composer.fill("Queued attachment must survive preview");
    await composer.press("Enter");
    await composer.fill("Unsent draft must survive preview");
    const preview = page.locator(".queued-message-row").getByRole("button", { name: "预览 screenshot-chat.png" });
    await expect(preview).toBeVisible();
    await preview.click();
    await expect.poll(() => page.evaluate(() => (window as any).__zustandStore.getState().rightStackTab)).toBe("preview");
    observations.push({ phase: "wide-preview", ...await observe(page) });
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(800, 800));
    await expect.poll(() => page.evaluate(() => innerWidth)).toBeLessThanOrEqual(800);
    await expect(page.getByRole("dialog", { name: "右侧面板" })).toBeVisible();
    await expect.poll(() => page.evaluate(() => (window as any).__zustandStore.getState().compactPanel)).toBe("right");
    observations.push({ phase: "narrow-before-escape", ...await observe(page) });
    await page.keyboard.press("Escape");
    observations.push({ phase: "after-escape", ...await observe(page) });
    await page.waitForTimeout(300);
    await expect.poll(() => page.evaluate(() => (window as any).__zustandStore.getState().isStreaming)).toBe(true);
    await expect(page.getByRole("dialog", { name: "右侧面板" })).toHaveCount(0);
    expect(outgoing.filter(command => command.type === "interrupt")).toEqual([]);
    await expect(page.locator(".queued-message-row img")).toHaveCount(1);
    await expect(composer).toHaveText("Unsent draft must survive preview");
  } finally {
    provider.releaseChildren();
    if (app) await app.close();
    await provider.close();
    await writeFile(path.join(evidence, "controlled-evidence.json"), JSON.stringify({ testRoot, observations,
      providerRequests: provider.requests, fixtureFailures: provider.failures, incomingEvents: incoming, outgoingCommands: outgoing }, null, 2));
  }
});

test("CONTROLLED: first draft failure restores its error, capabilities and unsent next input", async () => {
  test.setTimeout(120_000);
  const testRoot = await mkdtemp(path.join(tmpdir(), "minicode-first-denial-"));
  const profile = path.join(testRoot, "profile"), data = path.join(profile, "data");
  const fixtureRoot = await workspaceFixtureRoot("minicode-first-denial-");
  const workspace = path.join(fixtureRoot, "workspace");
  await mkdir(data, { recursive: true });
  await mkdir(path.join(profile, "config"), { recursive: true });
  await mkdir(workspace, { recursive: true });
  await writeFile(path.join(data, "active_workspace.json"), JSON.stringify({ root: workspace }));
  await writeFile(path.join(data, "trusted_workspaces.json"), JSON.stringify({ version: 1, roots: [workspace] }));
  await writeFile(path.join(profile, "desktop-preferences.json"), JSON.stringify({ localeOverride: "zh-CN", confirmBeforeClose: "never",
    turnCompletionNotifications: "never", permissionNotifications: false, questionNotifications: false }));
  await writeFile(path.join(profile, "settings.json"), JSON.stringify({ agent: { code_mode_only: false, max_iterations: 12 },
    features: { memories: false, multi_agent: true } }));
  const provider = new ControlledProvider("root-provider-error"), incoming: Fact[] = [], outgoing: Fact[] = [];
  const providerUrl = await provider.start();
  let app: ElectronApplication | undefined;
  try {
    app = await launch(profile, providerUrl, true);
    let page = await app.firstWindow();
    // Electron's unload coordinator owns draft persistence and permits exit.
    // Observing the dialog keeps Playwright from auto-dismissing the same one.
    page.on("dialog", dialog => { expect(dialog.type()).toBe("beforeunload"); });
    await isolateQaWindow(app, page);
    await expect.poll(() => page.evaluate(() => Boolean((window as any).__zustandStore?.getState().isConnected)), { timeout: 60_000 }).toBe(true);
    await attachWireEvidence(page, incoming, outgoing);
    const composer = page.locator(".composer-input-region").getByRole("textbox", { name: "消息输入", exact: true });
    const prompt = "CONTROLLED_ROOT_PROVIDER_ERROR: First draft provider denial.";
    await composer.fill(prompt);
    await expect(composer).toHaveText(prompt);
    await expect.poll(() => page.evaluate(() => {
      const s = (window as any).__zustandStore.getState();
      const draft = s.conversationDrafts[s.activeConversationDraftId];
      return s.composerDraftsReady && !s.pendingConversationSwitchId && !draft?.preferencesLoading && !draft?.selectionLoading;
    })).toBe(true);
    await composer.press("Enter");
    await expect.poll(() => outgoing.map(command => command.type)).toContain("conversation.switch");
    await expect.poll(() => page.evaluate(() => (window as any).__zustandStore.getState().messages
      .some((message: Fact) => message.role === "assistant" && message.terminalStatus === "failed")), { timeout: 60_000 }).toBe(true);
    const conversation = await page.evaluate(() => (window as any).__zustandStore.getState().conversationId);
    expect(conversation).toBeTruthy();
    expect(outgoing.find(command => command.type === "conversation.switch" && command.conversation_id === conversation))
      .toMatchObject({ defer_runtime_capabilities: true });
    await expect.poll(() => page.evaluate(() => Array.isArray((window as any).__zustandStore.getState().runtimeCapabilities?.tools)), { timeout: 30_000 }).toBe(true);
    const expand = page.getByRole("button", { name: "展开处理步骤" });
    if (await expand.isVisible()) await expand.click();
    await expect(page.locator(".error-cell-notice")).toHaveCount(1);
    await expect(page.locator(".error-cell-notice")).toContainText("CONTROLLED_GATEWAY_POLICY_REASON");
    await composer.fill("保留尚未发送的下一条输入");
    await app.close();
    app = await launch(profile, providerUrl, true);
    page = await app.firstWindow();
    page.on("dialog", dialog => { expect(dialog.type()).toBe("beforeunload"); });
    await isolateQaWindow(app, page);
    await expect.poll(() => page.evaluate(() => Boolean((window as any).__zustandStore?.getState().isConnected)), { timeout: 60_000 }).toBe(true);
    await expect.poll(() => page.evaluate(() => (window as any).__zustandStore.getState().conversationId)).toBe(conversation);
    await expect(page.locator(".composer-input-region").getByRole("textbox", { name: "消息输入", exact: true })).toContainText("保留尚未发送的下一条输入");
    const restoredExpand = page.getByRole("button", { name: "展开处理步骤" });
    if (await restoredExpand.isVisible()) await restoredExpand.click();
    await expect(page.locator(".error-cell-notice")).toHaveCount(1);
    await expect(page.locator(".error-cell-notice")).toContainText("CONTROLLED_GATEWAY_POLICY_REASON");
  } finally {
    if (app) await app.close();
    await provider.close();
  }
});

test("CONTROLLED: root provider denial retains the real reason through restart", async () => {
  test.setTimeout(120_000);
  const testRoot = await mkdtemp(path.join(tmpdir(), "minicode-provider-denial-"));
  const profile = path.join(testRoot, "profile"), data = path.join(profile, "data");
  const fixtureRoot = await workspaceFixtureRoot("minicode-provider-denial-");
  const workspace = path.join(fixtureRoot, "workspace"), evidence = path.join(evidenceRoot, "provider-denial");
  await mkdir(data, { recursive: true });
  await mkdir(path.join(profile, "config"), { recursive: true });
  await mkdir(workspace, { recursive: true });
  await mkdir(evidence, { recursive: true });
  await writeFile(path.join(data, "active_workspace.json"), JSON.stringify({ root: workspace }));
  await writeFile(path.join(data, "trusted_workspaces.json"), JSON.stringify({ version: 1, roots: [workspace] }));
  await writeFile(path.join(profile, "desktop-preferences.json"), JSON.stringify({ localeOverride: "zh-CN", confirmBeforeClose: "never",
    turnCompletionNotifications: "never", permissionNotifications: false, questionNotifications: false }));
  await writeFile(path.join(profile, "settings.json"), JSON.stringify({ agent: { code_mode_only: false, max_iterations: 12 },
    features: { memories: false, multi_agent: true } }));
  const provider = new ControlledProvider("root-provider-error"), incoming: Fact[] = [], outgoing: Fact[] = [], observations: Fact[] = [];
  const providerUrl = await provider.start();
  let app: ElectronApplication | undefined;
  const messages = (page: Page) => page.evaluate(() => (window as any).__zustandStore.getState().messages);
  const showReason = async (page: Page) => {
    const process = page.getByRole("region", { name: "Agent 处理进度", exact: true });
    await expect(process).toBeVisible();
    // The terminal notice is outside the collapsible timeline. Diagnostics
    // and unrelated tool disclosures must not be required to see the reason.
    const denial = process.locator(".error-cell-notice[role=alert]");
    await expect(denial).toHaveCount(1);
    await expect(denial).toBeVisible();
    await expect(denial).toContainText("CONTROLLED_GATEWAY_POLICY_REASON: project policy disallows this model");
  };
  try {
    app = await launch(profile, providerUrl, true);
    let page = await app.firstWindow();
    await isolateQaWindow(app, page);
    await expect.poll(() => page.evaluate(() => Boolean((window as any).__zustandStore?.getState().isConnected)), { timeout: 60_000 }).toBe(true);
    await attachWireEvidence(page, incoming, outgoing);
    await page.evaluate(async root => {
      const store = (window as any).__zustandStore;
      store.getState().setWorkingDirectory(root);
      await store.getState().createConversation({ bindWorkspace: true, workspaceRoot: root, appMode: "cowork" });
      store.getState().setPermissionMode("bypass");
    }, workspace);
    const composer = page.locator(".composer-input-region").getByRole("textbox", { name: "消息输入", exact: true });
    await composer.fill("CONTROLLED_ROOT_PROVIDER_ERROR: Preserve the gateway denial reason.");
    await composer.press("Enter");
    await expect.poll(() => provider.counts.get("root-provider-error"), { timeout: 45_000 }).toBe(1);
    await expect.poll(() => page.evaluate(() => (window as any).__zustandStore.getState().isStreaming), { timeout: 60_000 }).toBe(false);
    const conversation = await page.evaluate(() => (window as any).__zustandStore.getState().conversationId);
    observations.push({ phase: "terminal", messages: await messages(page) });
    await expect(page.getByText("CONTROLLED_ROOT_PROVIDER_ERROR: Preserve the gateway denial reason.")).toBeVisible();
    await showReason(page);
    await app.close();
    app = await launch(profile, providerUrl, true);
    page = await app.firstWindow();
    await isolateQaWindow(app, page);
    await expect.poll(() => page.evaluate(() => Boolean((window as any).__zustandStore?.getState().isConnected)), { timeout: 60_000 }).toBe(true);
    await expect.poll(() => page.evaluate(() => (window as any).__zustandStore.getState().conversationId)).toBe(conversation);
    observations.push({ phase: "restored", messages: await messages(page) });
    await showReason(page);
  } finally {
    if (app) await app.close();
    await provider.close();
    await writeFile(path.join(evidence, "controlled-evidence.json"), JSON.stringify({ testRoot, observations,
      providerRequests: provider.requests, incomingEvents: incoming, outgoingCommands: outgoing }, null, 2));
  }
});

test("CONTROLLED: root provider retry preserves the opened row, latest reason and full durable evidence through restart", async () => {
  test.setTimeout(120_000);
  const testRoot = await mkdtemp(path.join(tmpdir(), "minicode-provider-retry-"));
  const profile = path.join(testRoot, "profile"), data = path.join(profile, "data");
  const fixtureRoot = await workspaceFixtureRoot("minicode-provider-retry-");
  const workspace = path.join(fixtureRoot, "workspace"), evidence = path.join(evidenceRoot, "provider-retry");
  await mkdir(data, { recursive: true });
  await mkdir(path.join(profile, "config"), { recursive: true });
  await mkdir(workspace, { recursive: true });
  await mkdir(evidence, { recursive: true });
  await writeFile(path.join(data, "active_workspace.json"), JSON.stringify({ root: workspace }));
  await writeFile(path.join(data, "trusted_workspaces.json"), JSON.stringify({ version: 1, roots: [workspace] }));
  await writeFile(path.join(profile, "desktop-preferences.json"), JSON.stringify({ localeOverride: "zh-CN", confirmBeforeClose: "never",
    turnCompletionNotifications: "never", permissionNotifications: false, questionNotifications: false }));
  await writeFile(path.join(profile, "settings.json"), JSON.stringify({ agent: { code_mode_only: false, max_iterations: 12 },
    features: { memories: false, multi_agent: true } }));
  const provider = new ControlledProvider("root-provider-retry"), incoming: Fact[] = [], outgoing: Fact[] = [], observations: Fact[] = [];
  const providerUrl = await provider.start();
  let app: ElectronApplication | undefined;
  const rateLimitReason = "CONTROLLED_RATE_LIMIT_REASON: regional quota is exhausted";
  const gatewayReason = "CONTROLLED_RETRY_GATEWAY_REASON: upstream queue was reset";
  const readReasons = (page: Page) => page.evaluate(() => (window as any).__zustandStore.getState().messages
    .flatMap((message: any) => message.blocks ?? [])
    .filter((block: any) => block.type === "progress" && block.providerState === "reconnecting" && block.errorMessage)
    .map((block: any) => ({ id: block.id, retryAttempt: block.retryAttempt, errorMessage: block.errorMessage })));
  let testFailure: string | undefined;
  const rawMessages = async (page: Page): Promise<{ conversationId: string; messages: Fact[] }> => page.evaluate(() => {
    const state = (window as any).__zustandStore.getState();
    return { conversationId: state.conversationId, messages: state.messages };
  });
  const durableTranscript = (conversationId: string): Fact[] => {
    // Use the backend reader so committed manifest projection records are included.
    const script = [
      "import json, sys",
      "from pathlib import Path",
      "from backend.conversations.repository import ConversationRepository",
      "record = ConversationRepository(Path(sys.argv[1]) / 'conversations').get_conversation(sys.argv[2])",
      "print(json.dumps(record.transcript, ensure_ascii=False))",
    ].join("\n");
    const result = spawnSync(pythonExecutable(), ["-c", script, data, conversationId], {
      cwd: repoRoot, encoding: "utf8", windowsHide: true, maxBuffer: 8 * 1024 * 1024,
      env: { ...process.env, PYTHONUTF8: "1", PYTHONIOENCODING: "utf-8" },
    });
    expect(result.status, result.stderr).toBe(0);
    return JSON.parse(result.stdout) as Fact[];
  };
  const retryFields = (block: Fact) => ({ type: block.type, id: block.id, stage: block.stage, phase: block.phase,
    status: block.status, message: block.message, summary: block.summary, visibility: block.visibility,
    detail: block.detail, providerState: block.providerState, retryAttempt: block.retryAttempt,
    maxRetries: block.maxRetries, retryAfterMs: block.retryAfterMs, errorMessage: block.errorMessage,
    operationId: block.operationId, statusCode: block.statusCode, providerErrorCode: block.providerErrorCode });
  const retryBlocks = (message: Fact): Fact[] => message.blocks.filter((block: Fact) =>
    block.type === "progress" && block.providerState === "reconnecting" && block.errorMessage);
  const showReason = async (page: Page, attempt = 2, reason = gatewayReason, mustBeOpen = false) => {
    const process = page.getByRole("region", { name: "Agent 处理进度", exact: true });
    await expect(process).toBeVisible();
    const toggle = process.getByRole("button", { name: "展开处理步骤", exact: true });
    if (await toggle.isVisible()) await toggle.click();
    // Native KnMC folds consecutive numbered retries into one stable row;
    // StreamError's disclosure belongs to the latest additionalDetails.
    const row = process.locator(".stream-error-cell");
    await expect(row).toHaveCount(1);
    await expect(row).toHaveAttribute("data-retry-attempt", String(attempt));
    await expect(row.locator('[data-source-icon="wifi-light-16"]')).toHaveCount(1);
    // 49173 localConversation.streamError renders a rolling numerator and
    // a separate denominator. Chromium can insert a space at that boundary.
    const label = attempt === 1 ? "服务器繁忙，正在重新连接" : "正在重新连接";
    const disclosure = row.getByRole("button", { name: new RegExp(`^${label} ${attempt}\\s*/5$`) });
    await expect(disclosure).toBeVisible();
    if (mustBeOpen) await expect(disclosure).toHaveAttribute("aria-expanded", "true");
    if (await disclosure.getAttribute("aria-expanded") === "false") await disclosure.click();
    await expect(disclosure).toHaveAttribute("aria-expanded", "true");
    await expect(process.locator(".stream-error-details")).toHaveCount(1);
    await expect(row.locator(".stream-error-details")).toBeVisible();
    await expect(row.locator(".stream-error-details")).toHaveText(reason);
  };
  try {
    app = await launch(profile, providerUrl, true);
    let page = await app.firstWindow();
    await isolateQaWindow(app, page);
    await expect.poll(() => page.evaluate(() => Boolean((window as any).__zustandStore?.getState().isConnected)), { timeout: 60_000 }).toBe(true);
    await attachWireEvidence(page, incoming, outgoing);
    await page.evaluate(async root => {
      const store = (window as any).__zustandStore;
      store.getState().setWorkingDirectory(root);
      await store.getState().createConversation({ bindWorkspace: true, workspaceRoot: root, appMode: "cowork" });
      store.getState().setPermissionMode("bypass");
    }, workspace);
    const composer = page.locator(".composer-input-region").getByRole("textbox", { name: "消息输入", exact: true });
    await composer.fill("CONTROLLED_ROOT_PROVIDER_RETRY: Preserve the real retry reason.");
    await composer.press("Enter");
    await expect.poll(() => provider.gates.has("retry-second-error"), { timeout: 45_000 }).toBe(true);
    await showReason(page, 1, rateLimitReason);
    observations.push({ phase: "first-reason-opened", reasons: await readReasons(page) });
    provider.releaseChildren();
    await expect.poll(() => provider.gates.has("retry-final-answer"), { timeout: 45_000 }).toBe(true);
    await showReason(page, 2, gatewayReason, true);
    observations.push({ phase: "opened-row-retains-latest-reason", reasons: await readReasons(page) });
    provider.releaseChildren();
    await expect(page.getByText("CONTROLLED_ROOT_PROVIDER_RETRY_FINAL", { exact: true })).toBeVisible({ timeout: 60_000 });
    await expect.poll(() => page.evaluate(() => (window as any).__zustandStore.getState().isStreaming)).toBe(false);
    expect(provider.counts.get("root-provider-retry")).toBe(3);
    const conversation = await page.evaluate(() => (window as any).__zustandStore.getState().conversationId);
    await showReason(page);
    const beforeRestart = await readReasons(page);
    expect(beforeRestart.map((reason: Fact) => reason.errorMessage)).toEqual([rateLimitReason, gatewayReason]);
    const commands = outgoing.filter(event => event.type === "user_message"
      && event.content === "CONTROLLED_ROOT_PROVIDER_RETRY: Preserve the real retry reason.");
    expect(commands).toHaveLength(1);
    const command = commands[0];
    expect(command.conversation_id).toBe(conversation);
    const starts = incoming.filter(event => event.type === "agent.run.started" && event.role === "main"
      && event.client_command_id === command.client_command_id && event.conversation_id === conversation);
    expect(starts).toHaveLength(1);
    const started = starts[0];
    expect(started.run_id).toMatch(/^run_/);
    expect(started).toMatchObject({ message_id: command.assistant_message_id, turn_id: started.run_id,
      client_command_type: "user_message" });
    const retries = incoming.filter(event => event.type === "agent.progress"
      && event.provider_state === "reconnecting" && event.error_message);
    expect(retries).toHaveLength(2);
    expect(retries.map(event => ({ retry_attempt: event.retry_attempt, error_message: event.error_message,
      status_code: event.status_code, provider_error_code: event.provider_error_code }))).toEqual([
      { retry_attempt: 1, error_message: "CONTROLLED_RATE_LIMIT_REASON: regional quota is exhausted",
        status_code: 429, provider_error_code: "controlled_quota" },
      { retry_attempt: 2, error_message: "CONTROLLED_RETRY_GATEWAY_REASON: upstream queue was reset",
        status_code: 503, provider_error_code: "controlled_retry" },
    ]);
    const operationId = `provider:connection:${started.turn_id}:iter:1`;
    for (const [index, event] of retries.entries()) {
      expect(event).toMatchObject({ conversation_id: conversation, message_id: command.assistant_message_id,
        turn_id: started.turn_id, client_command_id: command.client_command_id, client_command_type: "user_message",
        operation_id: operationId, id: `${operationId}:error:provider:${started.turn_id}:iter:1:${index + 1}:reconnecting`,
        max_retries: 5, retry_after_ms: 0 });
    }
    const expectedRetryBlocks = retries.map(event => ({ type: "progress", id: event.id, stage: event.stage,
      phase: event.phase, status: event.status, message: event.message, summary: event.summary,
      visibility: event.visibility, detail: event.detail, providerState: event.provider_state,
      retryAttempt: event.retry_attempt, maxRetries: event.max_retries, retryAfterMs: event.retry_after_ms,
      errorMessage: event.error_message, operationId: event.operation_id, statusCode: event.status_code,
      providerErrorCode: event.provider_error_code }));
    await expect.poll(() => durableTranscript(conversation)
      .filter(message => message.id === command.assistant_message_id && message.terminal_status === "completed")).toHaveLength(1);
    const durableBefore = durableTranscript(conversation), terminal = await rawMessages(page);
    observations.push({ phase: "terminal", ...terminal, materializedDurableTranscript: durableBefore });
    const durableOwners = durableBefore.filter(message => message.id === command.assistant_message_id);
    expect(durableOwners).toHaveLength(1);
    const durableOwner = durableOwners[0];
    expect(durableOwner).toMatchObject({ role: "assistant", turn_id: started.turn_id,
      terminal_status: "completed", content: "CONTROLLED_ROOT_PROVIDER_RETRY_FINAL" });
    expect(durableBefore.filter(message => message.id === command.user_message_id)).toHaveLength(1);
    expect(retryBlocks(durableOwner).map(retryFields)).toEqual(expectedRetryBlocks);
    for (const block of retryBlocks(durableOwner)) {
      expect(Number.isInteger(block.timestamp)).toBe(true);
      expect(block.timestamp).toBeGreaterThan(0);
    }
    expect(terminal.conversationId).toBe(conversation);
    const liveOwners = terminal.messages.filter(message => message.id === command.assistant_message_id);
    expect(liveOwners).toHaveLength(1);
    const liveOwner = liveOwners[0];
    expect(liveOwner).toMatchObject({ role: "assistant", turnId: started.turn_id,
      terminalStatus: "completed", content: "CONTROLLED_ROOT_PROVIDER_RETRY_FINAL" });
    expect(retryBlocks(liveOwner).map(retryFields)).toEqual(expectedRetryBlocks);
    // Live blocks use wire ISO clocks; durable blocks use producer now_ms.
    // Preserve both full records and verify each clock against its real owner.
    expect(retryBlocks(liveOwner).map(block => block.timestamp)).toEqual(retries.map(event => Date.parse(event.timestamp)));
    await capture(app, page, "provider-retry-01-latest-disclosure-original-blocks-retained");
    await app.close();
    app = await launch(profile, providerUrl, true);
    page = await app.firstWindow();
    await isolateQaWindow(app, page);
    await attachWireEvidence(page, incoming, outgoing);
    await expect.poll(() => page.evaluate(() => Boolean((window as any).__zustandStore?.getState().isConnected)), { timeout: 60_000 }).toBe(true);
    await expect.poll(() => page.evaluate(() => (window as any).__zustandStore.getState().conversationId)).toBe(conversation);
    await expect(page.getByText("CONTROLLED_ROOT_PROVIDER_RETRY_FINAL", { exact: true })).toBeVisible();
    // Native reconnect detail owns the latest notification. The durable
    // transcript must also retain both actual source events after restart.
    await showReason(page);
    const afterRestart = await readReasons(page);
    expect(afterRestart).toEqual(beforeRestart);
    const durableAfter = durableTranscript(conversation), restored = await rawMessages(page);
    observations.push({ phase: "restored", beforeRestart, afterRestart, ...restored, materializedDurableTranscript: durableAfter });
    expect(durableAfter).toEqual(durableBefore);
    expect(restored.conversationId).toBe(conversation);
    const restoredOwners = restored.messages.filter(message => message.id === command.assistant_message_id);
    expect(restoredOwners).toHaveLength(1);
    const restoredOwner = restoredOwners[0];
    expect(restoredOwner).toMatchObject({ role: "assistant", turnId: started.turn_id,
      terminalStatus: "completed", content: "CONTROLLED_ROOT_PROVIDER_RETRY_FINAL" });
    expect(restoredOwner.blocks).toEqual(durableOwner.blocks);
    expect(retryBlocks(restoredOwner).map(retryFields)).toEqual(expectedRetryBlocks);
    await capture(app, page, "provider-retry-02-restored-disclosure-and-full-durable-owner");
    expect(provider.counts.get("root-provider-retry")).toBe(3);
    expect(provider.failures).toEqual([]);
  } catch (error) {
    testFailure = error instanceof Error ? error.stack || error.message : String(error);
    throw error;
  } finally {
    if (app) await app.close();
    await provider.close();
    await writeFile(path.join(evidence, "controlled-evidence.json"), JSON.stringify({ testRoot, observations,
      passed: !testFailure && observations.length === 4, testFailure,
      providerRequests: provider.requests, incomingEvents: incoming, outgoingCommands: outgoing }, null, 2));
  }
});

test("CONTROLLED: uploaded Markdown opens its real rendered attachment preview", async () => {
  test.setTimeout(120_000);
  const testRoot = await mkdtemp(path.join(tmpdir(), "minicode-document-preview-"));
  const profile = path.join(testRoot, "profile"), data = path.join(profile, "data");
  const fixtureRoot = await workspaceFixtureRoot("minicode-document-preview-");
  const workspace = path.join(fixtureRoot, "workspace"), evidence = path.join(evidenceRoot, "document-preview");
  const name = "controlled-report.md", heading = "受控文档预览", paragraph = "这段内容来自真实上传的 Markdown 附件。";
  const markdown = `# ${heading}\n\n${paragraph}\n\n## 详细内容\n\n- 保留原始文本和附件归属\n- 验证源码与渲染切换\n`;
  await mkdir(data, { recursive: true });
  await mkdir(path.join(profile, "config"), { recursive: true });
  await mkdir(workspace, { recursive: true });
  await mkdir(evidence, { recursive: true });
  await writeFile(path.join(fixtureRoot, name), markdown, "utf8");
  await writeFile(path.join(data, "active_workspace.json"), JSON.stringify({ root: workspace }));
  await writeFile(path.join(data, "trusted_workspaces.json"), JSON.stringify({ version: 1, roots: [workspace] }));
  await writeFile(path.join(profile, "desktop-preferences.json"), JSON.stringify({ localeOverride: "zh-CN", confirmBeforeClose: "never",
    turnCompletionNotifications: "never", permissionNotifications: false, questionNotifications: false }));
  await writeFile(path.join(profile, "settings.json"), JSON.stringify({ agent: { code_mode_only: false, max_iterations: 12 },
    features: { memories: false, multi_agent: true } }));
  const provider = new ControlledProvider("queue-regen"), incoming: Fact[] = [], outgoing: Fact[] = [], observations: Fact[] = [];
  const providerUrl = await provider.start();
  let app: ElectronApplication | undefined;
  try {
    app = await launch(profile, providerUrl, true);
    const page = await app.firstWindow();
    await app.evaluate(({ BrowserWindow }) => {
      const window = BrowserWindow.getAllWindows()[0];
      window.webContents.setBackgroundThrottling(false);
      window.setContentSize(2048, 1104);
    });
    await expect.poll(() => page.evaluate(() => Boolean((window as any).__zustandStore?.getState().isConnected)), { timeout: 60_000 }).toBe(true);
    await attachWireEvidence(page, incoming, outgoing);
    await page.evaluate(async root => {
      const store = (window as any).__zustandStore;
      store.getState().setWorkingDirectory(root);
      await store.getState().createConversation({ bindWorkspace: true, workspaceRoot: root, appMode: "cowork" });
      store.getState().setPermissionMode("bypass");
    }, workspace);
    await pickComposerFiles(app, page, [path.join(fixtureRoot, name)], path.join(evidenceRoot, `native-attachment-picker-${test.info().testId}.json`));
    await sendPrompt(page, "CONTROLLED_QUEUE_FIRST: Review the attached report.", "CONTROLLED_QUEUE_FIRST_FINAL");
    await page.getByRole("button", { name, exact: true }).click();
    await expect(page.getByRole("heading", { name: heading, exact: true })).toBeVisible({ timeout: 30_000 });
    await expect(page.getByText(paragraph, { exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: "查看源代码", exact: true })).toBeVisible();
    observations.push({ phase: "rendered", preview: await page.evaluate(() => (window as any).__zustandStore.getState().previewArtifact) });
    await capture(app, page, "document-preview/rendered-attachment");
    await page.getByRole("button", { name: "查看源代码", exact: true }).click();
    await expect(page.locator("[data-preview-mode=artifact] pre")).toContainText(`# ${heading}`);
    await page.getByRole("button", { name: "查看预览", exact: true }).click();
    await expect(page.getByRole("heading", { name: heading, exact: true })).toBeVisible();
    expect(provider.failures).toEqual([]);
  } finally {
    if (app) await app.close();
    await provider.close();
    await writeFile(path.join(evidence, "controlled-evidence.json"), JSON.stringify({ testRoot, observations,
      providerRequests: provider.requests, incomingEvents: incoming, outgoingCommands: outgoing }, null, 2));
  }
});

test("CONTROLLED: workspace Markdown stays usable in the narrow drawer without saving the editor", async () => {
  test.setTimeout(120_000);
  const testRoot = await mkdtemp(path.join(tmpdir(), "minicode-document-preview-"));
  const profile = path.join(testRoot, "profile"), data = path.join(profile, "data");
  const fixtureRoot = await workspaceFixtureRoot("minicode-document-preview-");
  const workspace = path.join(fixtureRoot, "workspace"), evidence = path.join(evidenceRoot, "workspace-markdown-narrow");
  const name = "controlled-report.md", heading = "受控文档预览", paragraph = "这段内容来自真实上传的 Markdown 附件。";
  const markdown = `# ${heading}\n\n${paragraph}\n\n## 详细内容\n\n- 保留原始文本和附件归属\n- 验证源码与渲染切换\n`;
  await mkdir(data, { recursive: true });
  await mkdir(path.join(profile, "config"), { recursive: true });
  await mkdir(workspace, { recursive: true });
  await mkdir(evidence, { recursive: true });
  await writeFile(path.join(fixtureRoot, name), markdown, "utf8");
  await writeFile(path.join(workspace, "controlled-workspace.md"), markdown, "utf8");
  await mkdir(path.join(workspace, ".vscode"));
  await writeFile(path.join(workspace, ".vscode/settings.json"), JSON.stringify({ "files.autoSave": "off" }));
  await writeFile(path.join(workspace, "draft-source.ts"), "export const base = 42;\n", "utf8");
  await writeFile(path.join(data, "active_workspace.json"), JSON.stringify({ root: workspace }));
  await writeFile(path.join(data, "trusted_workspaces.json"), JSON.stringify({ version: 1, roots: [workspace] }));
  await writeFile(path.join(profile, "desktop-preferences.json"), JSON.stringify({ localeOverride: "zh-CN", confirmBeforeClose: "never",
    turnCompletionNotifications: "never", permissionNotifications: false, questionNotifications: false }));
  await writeFile(path.join(profile, "settings.json"), JSON.stringify({ agent: { code_mode_only: false, max_iterations: 12 },
    features: { memories: false, multi_agent: true } }));
  const provider = new ControlledProvider("queue-regen"), incoming: Fact[] = [], outgoing: Fact[] = [], observations: Fact[] = [];
  const providerUrl = await provider.start();
  let app: ElectronApplication | undefined;
  try {
    // A real commit makes the workspace API and rendered line provenance observable.
    const gitEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")));
    const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=Preview Author", "-c", "user.email=preview@example.invalid",
      "-c", "commit.gpgSign=false", "-c", "core.hooksPath=.git/no-hooks", ...args],
      { cwd: workspace, env: { ...gitEnv, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: path.join(testRoot, "empty-gitconfig") }, encoding: "utf8" }).trim();
    git("init", "-q", "-b", "main");
    git("add", "--", "controlled-workspace.md");
    git("commit", "-qm", "Add preview document");
    const revision = git("rev-parse", "HEAD");
    app = await launch(profile, providerUrl, true);
    const page = await app.firstWindow();
    await app.evaluate(({ BrowserWindow }) => {
      const window = BrowserWindow.getAllWindows()[0];
      window.webContents.setBackgroundThrottling(false);
      window.setContentSize(1638, 889);
      window.webContents.setZoomFactor(1.1);
    });
    await expect.poll(() => page.evaluate(() => Boolean((window as any).__zustandStore?.getState().isConnected)), { timeout: 60_000 }).toBe(true);
    await attachWireEvidence(page, incoming, outgoing);
    await page.evaluate(async root => {
      const store = (window as any).__zustandStore;
      store.getState().setWorkingDirectory(root);
      await store.getState().createConversation({ bindWorkspace: true, workspaceRoot: root, appMode: "cowork" });
      store.getState().setPermissionMode("bypass");
    }, workspace);
    await pickComposerFiles(app, page, [path.join(fixtureRoot, name)], path.join(evidenceRoot, `native-attachment-picker-${test.info().testId}.json`));
    await sendPrompt(page, "CONTROLLED_QUEUE_FIRST: Review the attached report and include the workspace reference.", "CONTROLLED_QUEUE_FIRST_FINAL");
    const editorPath = path.join(workspace, "draft-source.ts");
    await page.evaluate(file => (window as any).__zustandStore.getState().openEditorFile(file), editorPath);
    await expect(page.locator('[data-source-workbench="vscode"]')).toHaveAttribute("data-source-status", "ready", { timeout: 45_000 });
    const editor = await sourceEditor(app, page, editorPath);
    await expect.poll(editor.read, { timeout: 15_000 }).toEqual({ text: "export const base = 42;", dirty: false });
    await editor.insert("/* UNSAVED_EDITOR_CHANGE */ ");
    const unsaved = { text: "/* UNSAVED_EDITOR_CHANGE */ export const base = 42;", dirty: true };
    await expect.poll(editor.read).toEqual(unsaved);
    await page.evaluate(() => (window as any).__zustandStore.getState().setAppMode("cowork"));
    await expect.poll(() => page.evaluate(() => innerWidth)).toBeGreaterThan(840);
    const left = page.locator(".mc-sidebar-left-resize-handle");
    await expect(left).toBeVisible();
    const leftBefore = await page.evaluate(() => (window as any).__zustandStore.getState().leftSidebarWidth);
    const leftBox = (await left.boundingBox())!;
    const leftX = leftBox.x + leftBox.width - 2;
    await page.mouse.move(leftX, leftBox.y + leftBox.height / 2);
    await expect(left.locator('[data-panel-resizer="vertical"]')).toHaveCSS("cursor", "col-resize");
    await page.mouse.down();
    await expect(left).toHaveAttribute("data-resizing", "true");
    await page.mouse.move(leftX - 80, leftBox.y + leftBox.height / 2, { steps: 8 });
    await page.mouse.up();
    await expect.poll(() => page.evaluate(() => (window as any).__zustandStore.getState().leftSidebarWidth)).toBeCloseTo(Math.max(240, leftBefore - 80), 0);
    observations.push({ phase: "wide-left-resized", ...await page.evaluate(() => ({
      width: innerWidth, dpr: devicePixelRatio,
      leftSidebarWidth: (window as any).__zustandStore.getState().leftSidebarWidth,
    })) });
    const fileLink = page.locator(".md-file-chip").filter({ hasText: "工作区文件" });
    await expect(fileLink).toBeVisible();
    await fileLink.click();
    const viewer = page.getByRole("region", { name: "文件查看器：工作区文件", exact: true });
    await expect(viewer.getByRole("heading", { name: heading, exact: true })).toBeVisible();
    const optionsButton = viewer.getByRole("button", { name: "文件预览选项", exact: true });
    await optionsButton.click();
    await expect(page.getByRole("menuitem", { name: "复制文件内容", exact: true })).toBeVisible();
    const previewToggle = page.getByRole("menuitemcheckbox", { name: "渲染预览", exact: true });
    const wrapToggle = page.getByRole("menuitemcheckbox", { name: "自动换行", exact: true });
    await expect(previewToggle).toBeChecked();
    await expect(wrapToggle).toHaveCount(0);
    const blameToggle = page.getByRole("menuitemcheckbox", { name: "Git 逐行追溯", exact: true });
    await expect(blameToggle).toHaveCount(0);
    await expect(optionsButton.locator('[data-source-icon="sliders-light-16"]')).toBeVisible();
    const control = await optionsButton.boundingBox();
    expect(control!.width).toBeCloseTo(32, 1);
    expect(control!.height).toBeCloseTo(32, 1);
    observations.push({ phase: "file-options", control, preview: await previewToggle.isChecked() });
    await page.keyboard.press("Escape");
    const resize = page.getByRole("separator", { name: "调整右侧栏宽度" });
    await expect(resize).toBeVisible();
    const layoutUnitsPerCssPixel = 64 * await app.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows()[0].webContents.getZoomFactor());
    const waitForSidebarLayout = async (reason: string) => {
      let previous: string | null = null;
      for (;;) {
        const layout = await resize.evaluate(async (element, scale) => {
          await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
          const rect = (owner: Element) => {
            const box = owner.getBoundingClientRect();
            return { x: box.x, y: box.y, width: box.width, height: box.height };
          };
          const handle = element as HTMLElement;
          const sidebar = handle.closest<HTMLElement>(".mc-sidebar-right")!;
          const owners = Array.from(document.querySelectorAll(".mc-sidebar-left, .mc-sidebar-right"));
          const animations = owners.flatMap(owner => owner.getAnimations().filter(animation =>
            animation.effect!.getComputedTiming().iterations !== Infinity
            && (animation.pending || !["finished", "idle"].includes(animation.playState))));
          const root = rect(handle), right = rect(sidebar);
          const overlay = Array.from(document.querySelectorAll<HTMLElement>(".mc-sidebar-right-resize-overlay"))
            .find(owner => owner.style.getPropertyValue("position-anchor") === handle.style.getPropertyValue("anchor-name"))!;
          const hitOwner = overlay.querySelector<HTMLElement>(".mc-sidebar-right-resize-target")!;
          const hitAnchor = rect(hitOwner);
          const target = getComputedStyle(hitOwner, "::after");
          const targetBox = { x: hitAnchor.x + parseFloat(target.left) + parseFloat(target.marginLeft),
            y: hitAnchor.y, width: hitAnchor.width, height: hitAnchor.height };
          const indicator = overlay.querySelector<HTMLElement>(".mc-sidebar-right-resize-line")!;
          const indicatorBox = rect(indicator);
          const line = { ...indicatorBox, centerX: indicatorBox.x + indicatorBox.width / 2 };
          const declaredWidth = parseFloat(sidebar.style.width);
          const ariaWidth = Number(handle.getAttribute("aria-valuenow"));
          // Chromium serializes style.width at a different precision from the
          // numeric ARIA value. Compare both against one layout unit at this zoom.
          const synchronized = Math.abs(ariaWidth - declaredWidth) < 1 / scale
            && Math.abs(right.width - declaredWidth) < 1 / scale;
          return { viewport: { width: innerWidth, height: innerHeight }, sidebars: owners.map(rect),
            stage: rect(sidebar.closest(".workbench-stage")!), root, right, target: targetBox, line,
            hitAnchor, overlay: rect(overlay), anchorName: handle.style.getPropertyValue("anchor-name"),
            positionAnchor: overlay.style.getPropertyValue("position-anchor"),
            targetCss: { insetInlineStart: target.insetInlineStart, marginInlineStart: target.marginInlineStart, pointerEvents: target.pointerEvents,
              ownerPointerEvents: getComputedStyle(hitOwner).pointerEvents,
              separatorPointerEvents: getComputedStyle(handle).pointerEvents,
              direction: getComputedStyle(hitOwner).direction },
            declaredWidth, ariaWidth, maximum: handle.getAttribute("aria-valuemax"), synchronized,
            idle: animations.length === 0 && !document.body.classList.contains("layout-dragging")
              && handle.dataset.resizing !== "true" };
        }, layoutUnitsPerCssPixel);
        const signature = JSON.stringify(layout);
        const stable = layout.idle && layout.synchronized && signature === previous;
        observations.push({ phase: `sidebar-layout-${reason}`, ...layout, stable });
        if (stable) return layout;
        previous = layout.idle && layout.synchronized ? signature : null;
      }
    };
    await resize.focus();
    await expect(resize).toBeFocused();
    await resize.press("Home");
    const afterHome = await waitForSidebarLayout("keyboard-Home");
    const rightMinimum = Number(await resize.getAttribute("aria-valuemin"));
    const keyboardMaximum = Number(await resize.getAttribute("aria-valuemax"));
    expect(afterHome.ariaWidth).toBeCloseTo(rightMinimum, 3);
    for (let i = 0; i < 7; i++) await resize.press("ArrowLeft");
    await expect.poll(async () => Number(await resize.getAttribute("aria-valuenow")))
      .toBeCloseTo(Math.min(keyboardMaximum, rightMinimum + 7 * 10), 3);
    await waitForSidebarLayout("keyboard-seven-ArrowLeft");
    const beforeRightDrag = await waitForSidebarLayout("before-right-drag");
    expect(beforeRightDrag.anchorName).toBe(beforeRightDrag.positionAnchor);
    expect(beforeRightDrag.targetCss.separatorPointerEvents).toBe("none");
    expect(beforeRightDrag.targetCss.ownerPointerEvents).toBe("none");
    expect(beforeRightDrag.targetCss.pointerEvents).toBe("auto");
    expect(parseFloat(beforeRightDrag.targetCss.insetInlineStart)).toBeCloseTo(beforeRightDrag.hitAnchor.width / 2, 1);
    expect(parseFloat(beforeRightDrag.targetCss.marginInlineStart)).toBeCloseTo(-1, 1);
    expect(beforeRightDrag.target.x).toBeCloseTo(beforeRightDrag.targetCss.direction === "rtl"
      ? beforeRightDrag.line.centerX - beforeRightDrag.target.width + 1 : beforeRightDrag.line.centerX - 1, 2);
    expect(Math.abs(beforeRightDrag.line.centerX - beforeRightDrag.right.x)).toBeLessThan(0.05);
    const rightBefore = Number(await resize.getAttribute("aria-valuenow"));
    const rightMaximum = Number(await resize.getAttribute("aria-valuemax"));
    const resizeBox = beforeRightDrag.target;
    const rightPoint = { x: resizeBox.x + resizeBox.width / 2, y: resizeBox.y + resizeBox.height / 2 };
    const rightHit = await page.evaluate(({ x, y, anchorName }) => {
      const hit = document.elementFromPoint(x, y)!;
      const overlay = hit.closest<HTMLElement>(".mc-sidebar-right-resize-overlay")!;
      return { isTarget: hit.matches(".mc-sidebar-right-resize-target"),
        ariaHidden: hit.getAttribute("aria-hidden"), positionAnchor: overlay.style.getPropertyValue("position-anchor"),
        anchorName, documentBoundary: overlay.parentElement!.parentElement === document.body };
    }, { ...rightPoint, anchorName: beforeRightDrag.anchorName });
    observations.push({ phase: "right-document-hit-owner", ...rightHit, point: rightPoint });
    expect(rightHit.isTarget).toBe(true);
    expect(rightHit.ariaHidden).toBe("true");
    expect(rightHit.positionAnchor).toBe(rightHit.anchorName);
    expect(rightHit.documentBoundary).toBe(true);
    await page.mouse.move(rightPoint.x, rightPoint.y);
    await page.mouse.down();
    await page.mouse.move(resizeBox.x + resizeBox.width / 2 - 70, resizeBox.y + resizeBox.height / 2, { steps: 7 });
    await page.mouse.up();
    await waitForSidebarLayout("after-right-drag");
    await expect.poll(async () => Number(await resize.getAttribute("aria-valuenow"))).toBeCloseTo(Math.min(rightMaximum, rightBefore + 70), 3);
    observations.push({ phase: "wide-markdown-resized", ...await page.evaluate(() => ({
      width: innerWidth, dpr: devicePixelRatio,
      leftSidebarWidth: (window as any).__zustandStore.getState().leftSidebarWidth,
      rightSidebarWidth: (window as any).__zustandStore.getState().rightSidebarWidth,
      rightSidebarWidthRatio: (window as any).__zustandStore.getState().rightSidebarWidthRatio,
    })) });
    await optionsButton.click();
    await previewToggle.click();
    await expect(optionsButton).toHaveAttribute("aria-expanded", "false");
    await expect(viewer.locator(".mc-file-viewer-code")).toContainText(`# ${heading}`);
    await optionsButton.click();
    await expect(previewToggle).not.toBeChecked();
    await expect(wrapToggle).toBeVisible();
    const wrapped = await wrapToggle.isChecked();
    await wrapToggle.click();
    await expect(optionsButton).toHaveAttribute("aria-expanded", "false");
    await optionsButton.click();
    await expect(wrapToggle).toHaveAttribute("aria-checked", String(!wrapped));
    await wrapToggle.click();
    await optionsButton.click();
    await expect(wrapToggle).toHaveAttribute("aria-checked", String(wrapped));
    await expect(blameToggle).toHaveAttribute("aria-checked", "false");
    const [response] = await Promise.all([
      // The CORS preflight can also return 200. Only the GET carries blame data.
      page.waitForResponse(res => res.request().method() === "GET" && new URL(res.url()).pathname === "/api/workspace/git/blame"),
      blameToggle.click(),
    ]);
    await expect(optionsButton).toHaveAttribute("aria-expanded", "false");
    expect(response.status()).toBe(200);
    expect(new URL(response.url()).searchParams.get("file")).toBe("controlled-workspace.md");
    const payload = await response.json();
    expect(payload.available).toBe(true);
    expect(payload.lines[0]).toMatchObject({ line: 1, author: "Preview Author", sha: revision, uncommitted: false });
    const annotations = viewer.locator('[data-file-blame="true"]');
    await expect(annotations.first()).toContainText("Preview Author · " + revision.slice(0, 7));
    await optionsButton.click();
    await expect(blameToggle).toBeChecked();
    await capture(app, page, "workspace-markdown-narrow/source-options");
    observations.push({ phase: "file-blame", status: response.status(), file: "controlled-workspace.md",
      revision, lines: payload.lines.length, label: await annotations.first().textContent() });
    await blameToggle.click();
    await expect(annotations).toHaveCount(0);
    await optionsButton.click();
    await expect(blameToggle).toHaveAttribute("aria-checked", "false");
    await previewToggle.click();
    await expect(viewer.getByRole("heading", { name: heading, exact: true })).toBeVisible();
    const goToLine = viewer.getByRole("button", { name: "转到行 (Ctrl+G)", exact: true });
    const lineInput = viewer.getByRole("textbox", { name: "行号", exact: true });
    await goToLine.press("Control+g");
    await expect(lineInput).toBeFocused();
    await lineInput.fill("-2");
    await lineInput.press("Escape");
    await expect(lineInput).toHaveCount(0);
    await expect(goToLine).toBeFocused();
    await expect(viewer.getByRole("heading", { name: heading, exact: true })).toBeVisible();
    const jumpTarget = viewer.locator('.mc-file-viewer-line[data-jump-target="true"]');
    for (const [input, number, text] of [["-1", "9", ""], ["-2", "8", "- 验证源码与渲染切换"]]) {
      await goToLine.click();
      await expect(lineInput).toHaveValue("");
      await lineInput.fill(input);
      await lineInput.press("Enter");
      await expect(lineInput).toHaveCount(0);
      await expect(jumpTarget).toHaveAttribute("data-line-number", number);
      await expect(jumpTarget.locator("code")).toHaveText(text);
      await expect(jumpTarget).toBeInViewport();
      await optionsButton.click();
      await expect(previewToggle).not.toBeChecked();
      await previewToggle.click();
      await expect(viewer.getByRole("heading", { name: heading, exact: true })).toBeVisible();
    }
    await viewer.getByRole("button", { name: "显示文件", exact: true }).click();
    await expect(page.getByRole("treeitem", { name: /controlled-workspace.md/ })).toBeVisible();
    await viewer.getByRole("button", { name: "隐藏文件", exact: true }).click();
    await viewer.getByRole("button", { name: "打开选项菜单", exact: true }).click();
    await expect(page.getByRole("menuitem", { name: "另存为…" })).toBeVisible();
    await page.keyboard.press("Escape");
    await capture(app, page, "workspace-markdown-narrow/wide-workspace-markdown");
    await app.evaluate(({ BrowserWindow }) => {
      const window = BrowserWindow.getAllWindows()[0];
      // Keep the real desktop minimum (480 DIP) and exercise a 400 CSS px drawer.
      window.webContents.setZoomFactor(1.2);
      window.setContentSize(480, 850);
    });
    await expect.poll(() => page.evaluate(() => innerWidth)).toBeLessThanOrEqual(420);
    await fileLink.click();
    await expect(page.getByRole("dialog", { name: "右侧面板" })).toBeVisible();
    await expect(viewer.locator(".mc-file-browser-header")).toBeVisible();
    for (const name of ["复制路径", "文件预览选项", "打开选项菜单", "显示文件"]) {
      await expect(viewer.getByRole("button", { name, exact: true })).toBeVisible();
    }
    await capture(app, page, "workspace-markdown-narrow/narrow-workspace-markdown");
    const boxes = await viewer.evaluate(element => {
      const headerElement = element.querySelector(".mc-file-browser-header")!;
      const header = headerElement.getBoundingClientRect();
      const controls = [...headerElement.querySelectorAll("button")].filter(element => element.getClientRects().length).map(element => {
        const rect = element.getBoundingClientRect();
        return { name: element.getAttribute("aria-label") ?? element.textContent, left: rect.left, right: rect.right };
      });
      const ancestors = [];
      for (let parent: Element | null = headerElement; parent; parent = parent.parentElement) {
        const rect = parent.getBoundingClientRect();
        const style = getComputedStyle(parent);
        ancestors.push({ className: parent.className, left: rect.left, right: rect.right, width: style.width,
          minWidth: style.minWidth, flex: style.flex, cssZoom: style.zoom });
      }
      return { viewportWidth: innerWidth, header: { left: header.left, right: header.right }, controls, ancestors };
    });
    observations.push({ phase: "narrow-workspace-markdown", boxes });
    expect(boxes.header.right).toBeGreaterThan(boxes.header.left);
    expect(boxes.header.left).toBeGreaterThanOrEqual(0);
    expect(boxes.header.right).toBeLessThanOrEqual(boxes.viewportWidth);
    expect(boxes.controls.length).toBeGreaterThanOrEqual(4);
    for (const control of boxes.controls) {
      expect(control.right).toBeGreaterThan(control.left);
      expect(control.left).toBeGreaterThanOrEqual(boxes.header.left);
      expect(control.right).toBeLessThanOrEqual(boxes.header.right);
    }
    await expect.poll(editor.read).toEqual(unsaved);
    await editor.dispose();
    expect(await readFile(editorPath, "utf8")).toBe("export const base = 42;\n");
  } finally {
    try {
      try { await app?.close(); } finally { await provider.close(); }
      await writeFile(path.join(evidence, "controlled-evidence.json"), JSON.stringify({ testRoot, observations,
        providerRequests: provider.requests, incomingEvents: incoming, outgoingCommands: outgoing }, null, 2));
    } finally {
      await Promise.all([testRoot, fixtureRoot].map(root => rm(root, { recursive: true, force: true })));
    }
  }
});

test("CONTROLLED: question response keeps exact whitespace and the unsent draft", async () => {
  test.setTimeout(120_000);
  const testRoot = await mkdtemp(path.join(tmpdir(), "minicode-question-input-"));
  const profile = path.join(testRoot, "profile"), data = path.join(profile, "data");
  const fixtureRoot = await workspaceFixtureRoot("minicode-question-input-");
  const workspace = path.join(fixtureRoot, "workspace"), evidence = path.join(evidenceRoot, "question-input");
  await mkdir(data, { recursive: true });
  await mkdir(path.join(profile, "config"), { recursive: true });
  await mkdir(workspace, { recursive: true });
  await mkdir(evidence, { recursive: true });
  await writeFile(path.join(data, "active_workspace.json"), JSON.stringify({ root: workspace }));
  await writeFile(path.join(data, "trusted_workspaces.json"), JSON.stringify({ version: 1, roots: [workspace] }));
  await writeFile(path.join(profile, "desktop-preferences.json"), JSON.stringify({ localeOverride: "zh-CN", confirmBeforeClose: "never",
    turnCompletionNotifications: "never", permissionNotifications: false, questionNotifications: false }));
  await writeFile(path.join(profile, "settings.json"), JSON.stringify({ agent: { code_mode_only: false, max_iterations: 12 },
    features: { memories: false, multi_agent: true } }));
  const provider = new ControlledProvider("question-input"), incoming: Fact[] = [], outgoing: Fact[] = [], observations: Fact[] = [];
  const providerUrl = await provider.start();
  const answer = "  exact first line\n    indented second line  ";
  let app: ElectronApplication | undefined;
  try {
    app = await launch(profile, providerUrl, true);
    let page = await app.firstWindow();
    await isolateQaWindow(app, page);
    await expect.poll(() => page.evaluate(() => Boolean((window as any).__zustandStore?.getState().isConnected)), { timeout: 60_000 }).toBe(true);
    await attachWireEvidence(page, incoming, outgoing);
    await page.evaluate(async root => {
      const store = (window as any).__zustandStore;
      store.getState().setWorkingDirectory(root);
      await store.getState().createConversation({ bindWorkspace: true, workspaceRoot: root, appMode: "cowork" });
      store.getState().setPermissionMode("bypass");
      store.getState().setAgentMode("plan");
    }, workspace);
    const composer = page.locator(".composer-input-region").getByRole("textbox", { name: "消息输入", exact: true });
    await composer.fill("CONTROLLED_QUESTION_PARENT: Ask a structured question.");
    await composer.press("Enter");
    await expect.poll(() => provider.gates.has("question-parent"), { timeout: 45_000 }).toBe(true);
    await pickComposerFiles(app, page, [path.join(repoRoot, "docs/assets/screenshot-chat.png")], path.join(evidenceRoot, `native-attachment-picker-${test.info().testId}.json`));
    await composer.fill("UNSENT_QUESTION_DRAFT");
    const draftAttachment = await page.evaluate(() => (window as any).__zustandStore.getState().attachments[0].artifactId);
    expect(draftAttachment).toBeTruthy();
    provider.releaseChildren();
    await expect(page.getByText("How should the exact input be retained?", { exact: true })).toBeVisible({ timeout: 30_000 });
    await expect(composer).toBeHidden();
    const input = page.getByRole("textbox", { name: "回答当前问题" });
    await input.fill(answer);
    await input.press("Enter");
    await expect(page.getByText("CONTROLLED_QUESTION_FINAL", { exact: true })).toBeVisible({ timeout: 60_000 });
    await expect.poll(() => page.evaluate(() => (window as any).__zustandStore.getState().isStreaming)).toBe(false);
    expect(outgoing.find(command => command.type === "control_response")?.response?.response?.answers?.detail?.answers).toEqual([answer]);
    const followup = provider.requests.find(request => request.route === "question-parent" && request.index === 1)!;
    expect(JSON.parse(String(followup.toolReceipts.find((item: Fact) => item.id === "controlled-question-parent-0")?.content)).answers.detail.answers).toEqual([answer]);
    await expect(composer).toHaveText("UNSENT_QUESTION_DRAFT");
    expect(await page.evaluate(() => (window as any).__zustandStore.getState().attachments[0]?.artifactId)).toBe(draftAttachment);
    const conversation = await page.evaluate(() => (window as any).__zustandStore.getState().conversationId);
    observations.push({ phase: "submitted", answers: [answer], draftAttachment });
    await app.close();
    app = await launch(profile, providerUrl, true);
    page = await app.firstWindow();
    await isolateQaWindow(app, page);
    await expect.poll(() => page.evaluate(() => Boolean((window as any).__zustandStore?.getState().isConnected)), { timeout: 60_000 }).toBe(true);
    await expect.poll(() => page.evaluate(() => (window as any).__zustandStore.getState().conversationId)).toBe(conversation);
    await expect(page.locator(".composer-input-region").getByRole("textbox", { name: "消息输入", exact: true })).toHaveText("UNSENT_QUESTION_DRAFT");
    await expect.poll(() => page.evaluate(() => (window as any).__zustandStore.getState().attachments[0]?.artifactId)).toBe(draftAttachment);
    const restored = await page.evaluate(() => (window as any).__zustandStore.getState().messages);
    const restoredRecord = restored.flatMap((message: Fact) => message.blocks ?? [])
      .find((block: Fact) => block.type === "tool_call" && block.record.name === "request_user_input")?.record;
    expect(restoredRecord?.status).toBe("success");
    expect(JSON.parse(restoredRecord.summary).answers.detail.answers).toEqual([answer]);
    observations.push({ phase: "restored", draftAttachment });
    expect(provider.failures).toEqual([]);
  } finally {
    provider.releaseChildren();
    if (app) await app.close();
    await provider.close();
    await writeFile(path.join(evidence, "controlled-evidence.json"), JSON.stringify({ testRoot, observations,
      providerRequests: provider.requests, fixtureFailures: provider.failures, incomingEvents: incoming, outgoingCommands: outgoing }, null, 2));
  }
});

test("CONTROLLED: native command approval timeout retains its diagnostic and draft through restart", async () => {
  test.setTimeout(120_000);
  const testRoot = await mkdtemp(path.join(tmpdir(), "minicode-approval-timeout-"));
  const profile = path.join(testRoot, "profile"), data = path.join(profile, "data");
  const fixtureRoot = await workspaceFixtureRoot("minicode-approval-timeout-");
  const workspace = path.join(fixtureRoot, "workspace"), evidence = path.join(evidenceRoot, "approval-timeout");
  await mkdir(data, { recursive: true });
  await mkdir(path.join(profile, "config"), { recursive: true });
  await mkdir(workspace, { recursive: true });
  await mkdir(evidence, { recursive: true });
  await writeFile(path.join(data, "active_workspace.json"), JSON.stringify({ root: workspace }));
  await writeFile(path.join(data, "trusted_workspaces.json"), JSON.stringify({ version: 1, roots: [workspace] }));
  await writeFile(path.join(profile, "desktop-preferences.json"), JSON.stringify({ localeOverride: "zh-CN", confirmBeforeClose: "never",
    turnCompletionNotifications: "never", permissionNotifications: false, questionNotifications: false }));
  await writeFile(path.join(profile, "settings.json"), JSON.stringify({ approval_policy: "untrusted", agent: { code_mode_only: false, max_iterations: 12, approval_timeout_seconds: 4 },
    features: { memories: false, multi_agent: true, guardian_approval: false } }));
  const provider = new ControlledProvider("approval-timeout"), incoming: Fact[] = [], outgoing: Fact[] = [], observations: Fact[] = [];
  const providerUrl = await provider.start();
  let app: ElectronApplication | undefined;
  const showDiagnostic = async (page: Page) => {
    const process = page.getByRole("region", { name: "Agent 处理进度", exact: true });
    await expect(process).toBeVisible();
    const toggle = process.locator("button[data-turn-disclosure-button][aria-expanded=false]");
    if (await toggle.isVisible()) await toggle.click();
    const work = process.locator("button[data-group-kind=work][aria-expanded=false]");
    if (await work.isVisible()) await work.click();
    const command = process.getByRole("button", { name: /命令详情.*approval-must-not-run\.txt/ });
    await expect(command).toBeVisible();
    if (await command.getAttribute("aria-expanded") === "false") await command.click();
    await expect(process.locator(".exec-cell-output-pre").filter({ hasText: "approval timed out after 4 seconds" })).toBeVisible();
    await expect(process.locator(".exec-cell-output-stdout")).toHaveCount(0);
    await expect(process.locator(".exec-cell-output-status")).toHaveCount(0);
  };
  try {
    app = await launch(profile, providerUrl, true);
    let page = await app.firstWindow();
    await isolateQaWindow(app, page);
    await expect.poll(() => page.evaluate(() => Boolean((window as any).__zustandStore?.getState().isConnected)), { timeout: 60_000 }).toBe(true);
    await attachWireEvidence(page, incoming, outgoing);
    await page.evaluate(async root => {
      const store = (window as any).__zustandStore;
      store.getState().setWorkingDirectory(root);
      await store.getState().createConversation({ bindWorkspace: true, workspaceRoot: root, appMode: "cowork" });
      if (!await store.getState().setPermissionMode("confirm")) throw new Error("Fixture permission mode was not accepted");
    }, workspace);
    const composer = page.locator(".composer-input-region").getByRole("textbox", { name: "消息输入", exact: true });
    await composer.fill("CONTROLLED_APPROVAL_PARENT: Ask before running the exact command.");
    await composer.press("Enter");
    await expect.poll(() => provider.gates.has("approval-parent"), { timeout: 45_000 }).toBe(true);
    expect(provider.requests.find(request => request.route === "approval-parent")?.tools).toContain("exec_command");
    await pickComposerFiles(app, page, [path.join(repoRoot, "docs/assets/screenshot-chat.png")], path.join(evidenceRoot, `native-attachment-picker-${test.info().testId}.json`));
    await composer.fill("UNSENT_APPROVAL_DRAFT");
    const draftAttachment = await page.evaluate(() => (window as any).__zustandStore.getState().attachments[0].artifactId);
    expect(draftAttachment).toBeTruthy();
    provider.releaseChildren();
    await expect(page.getByRole("button", { name: "允许一次", exact: true })).toBeVisible({ timeout: 30_000 });
    await expect(page.getByText("CONTROLLED_APPROVAL_FINAL", { exact: true })).toBeVisible({ timeout: 60_000 });
    await expect.poll(() => page.evaluate(() => (window as any).__zustandStore.getState().isStreaming)).toBe(false);
    const result = incoming.find(event => event.type === "tool_result" && event.id === "controlled-approval-parent-0")!;
    expect(result).toMatchObject({ status: "blocked", error_kind: "approval_rejected" });
    expect(result.summary).toContain("approval timed out after 4 seconds");
    expect(result.execution_started_at).toBeUndefined();
    expect(existsSync(path.join(workspace, "approval-must-not-run.txt"))).toBe(false);
    await showDiagnostic(page);
    await expect(composer).toHaveText("UNSENT_APPROVAL_DRAFT");
    expect(await page.evaluate(() => (window as any).__zustandStore.getState().attachments[0]?.artifactId)).toBe(draftAttachment);
    const conversation = await page.evaluate(() => (window as any).__zustandStore.getState().conversationId);
    observations.push({ phase: "timed-out", result, draftAttachment });
    await app.close();
    app = await launch(profile, providerUrl, true);
    page = await app.firstWindow();
    await isolateQaWindow(app, page);
    await expect.poll(() => page.evaluate(() => Boolean((window as any).__zustandStore?.getState().isConnected)), { timeout: 60_000 }).toBe(true);
    await expect.poll(() => page.evaluate(() => (window as any).__zustandStore.getState().conversationId)).toBe(conversation);
    await expect(page.getByText("CONTROLLED_APPROVAL_FINAL", { exact: true })).toBeVisible();
    await showDiagnostic(page);
    await expect(page.locator(".composer-input-region").getByRole("textbox", { name: "消息输入", exact: true })).toHaveText("UNSENT_APPROVAL_DRAFT");
    await expect.poll(() => page.evaluate(() => (window as any).__zustandStore.getState().attachments[0]?.artifactId)).toBe(draftAttachment);
    observations.push({ phase: "restored", draftAttachment });
    expect(provider.failures).toEqual([]);
  } finally {
    provider.releaseChildren();
    if (app) await app.close();
    await provider.close();
    await writeFile(path.join(evidence, "controlled-evidence.json"), JSON.stringify({ testRoot, observations,
      providerRequests: provider.requests, fixtureFailures: provider.failures, incomingEvents: incoming, outgoingCommands: outgoing }, null, 2));
  }
});
