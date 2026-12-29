/** The model alone is deterministic. The desktop, JavaScript VM, nested tools,
 * child agents, WebSocket events and persisted transcript are production code. */
import { _electron as electron, expect, test, type ElectronApplication, type Locator, type Page } from "@playwright/test";
import { createServer } from "node:http";
import { createServer as createPortServer } from "node:net";
import { createRequire } from "node:module";
import { mkdir, mkdtemp, readFile, readdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { isolatedElectronArgs, electronFrontendEnv, hostShellCommand, frontendFile } from "./fixtures/electron";

type Fact = Record<string, any>;
type WireMessage = { role: string; content: string | Array<{ text?: string }>; name?: string };
type ProviderRequest = { model: string; messages: WireMessage[]; tools?: Array<{ function: { name: string } }> };
const repoRoot = path.resolve(import.meta.dirname, "../../..");
const desktopRoot = path.join(repoRoot, "desktop");
const electronExecutable = createRequire(path.join(desktopRoot, "package.json"))("electron") as string;
const evidenceRoot = path.resolve(process.env.MINICODE_PROJECTION_E2E_EVIDENCE_ROOT || path.join(repoRoot, "artifacts", "code-projection-folding-e2e"));
const fixtureModel = "minicode-code-projection-loopback";
const mainFinal = "PROJECTION_MAIN_FINAL";
const parseFailureFile = "projection-unstarted.html";
// The newline in this quoted patch must fail before apply_patch starts.
const parseFailureCode = `await tools.apply_patch("*** Begin Patch\\n*** Add File: ${parseFailureFile}\\n+<!doctype html>
+<html>PROJECTION_UNSTARTED_WRITE</html>\\n*** End Patch");`;
const editPatch = ["*** Begin Patch", "*** Update File: fact-parent.txt",
  "@@", "-PROJECTION_FILE_PARENT=actual file bytes", "+PROJECTION_FILE_PARENT=edited file bytes",
  "@@", "-PROJECTION_FILE_PARENT=actual file bytes", "+PROJECTION_FILE_PARENT=edited file bytes", "*** End Patch"].join("\n");
const parentStdoutCommand = [
  "Write-Output 'PROJECTION_COMMAND_STDOUT'; Start-Sleep -Seconds 5",
  "printf '%s\\n' PROJECTION_COMMAND_STDOUT; sleep 5",
] as const;
const parentNonzeroCommand = [
  "Write-Error 'PROJECTION_COMMAND_STDERR' -ErrorAction Continue; exit 7",
  "printf '%s\\n' PROJECTION_COMMAND_STDERR >&2; exit 7",
] as const;
const childNonzeroCommand = [
  "Write-Error 'PROJECTION_CHILD_COMMAND_STDERR' -ErrorAction Continue; exit 7",
  "printf '%s\\n' PROJECTION_CHILD_COMMAND_STDERR >&2; exit 7",
] as const;

function commandCode(windowsCommand: string, posixCommand: string): string {
  const command = hostShellCommand(windowsCommand, posixCommand);
  return `text(await tools.exec_command(${JSON.stringify({ cmd: command, login: false, yield_time_ms: 10000 })}));`;
}

function messageText(message: WireMessage): string {
  return typeof message.content === "string" ? message.content : message.content.map((part) => part.text || "").join("\n");
}

function codeModeReport(toolText: string): Fact | undefined {
  const header = /^(?:Script running with cell ID ([^\n]+)|Script (completed|failed|terminated))\nWall time [^\n]+\nOutput:\n/.exec(toolText);
  if (!header) return undefined;
  const output = toolText.slice(header[0].length);
  return {
    status: header[1] ? "running" : header[2], cell_id: header[1], output,
    error: /(?:^|\n)Script error:\n([\s\S]*)$/.exec(output)?.[1],
  };
}

class ProjectionProvider {
  readonly requests: Fact[] = [];
  readonly failures: Fact[] = [];
  readonly stages = new Map<string, number>();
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
    // Completion notifications contain the child’s answer. Route on the
    // original prompt so a received CHILD_*_FINAL cannot reopen its gate.
    const userText = body.messages.filter((message) => message.role === "user").map(messageText)
      .find((value) => /PROJECTION_(PARENT|CHILD_A|CHILD_B):/.test(value)) || "";
    const memoryConsolidation = body.messages.some((message) => messageText(message).includes("## Memory Writing Agent: Phase 2 (Consolidation)"));
    const route = memoryConsolidation ? "memory-consolidation" : !body.tools?.length ? "auxiliary" : userText.includes("PROJECTION_CHILD_A:") ? "child-a"
      : userText.includes("PROJECTION_CHILD_B:") ? "child-b" : "parent";
    const tools = body.tools?.map((tool) => tool.function.name) || [];
    const index = this.requests.filter((item) => item.route === route).length;
    const stage = this.stages.get(route) || 0;
    const toolMessage = body.messages.findLast((message) => message.role === "tool");
    // The model receives the native Code Mode body. JSON display receipts
    // remain independent in the production tool_result events below.
    const toolText = toolMessage ? messageText(toolMessage) : "";
    const report = codeModeReport(toolText);
    this.requests.push({ at: Date.now(), route, index, stage, model: body.model, tools, report });
    let content = "";
    let contractFailure = "";
    let calls: Array<{ id: string; type: "function"; function: { name: string; arguments: string } }> = [];
    const call = (name: string, args: Fact) => {
      if (!tools.includes(name)) {
        contractFailure = `${route}: production schema ${name} was not exposed`;
        return;
      }
      calls = [{ id: `projection-${route}-${index}`, type: "function", function: { name, arguments: JSON.stringify(args) } }];
    };
    if (route === "memory-consolidation") {
      expect(tools.slice().sort()).toEqual(["apply_patch", "edit_file", "glob_files", "grep_files", "list_files", "read_artifact", "read_file", "write_file"]);
      content = "Controlled memory consolidation: no file changes needed.";
    } else if (route === "auxiliary") content = "代码投影与子任务折叠验收";
    else if (["read_file", "task", "exec_command", "apply_patch", "multi_agent_v1__spawn_agent"].some(name => tools.includes(name))) {
      contractFailure = `${route}: code_mode_only unexpectedly exposed direct nested tools`;
    } else if (report?.status === "running") {
      call("wait", { cell_id: report.cell_id, yield_time_ms: 10000, max_tokens: route === "parent" && stage === 1 && index === 1 ? 256 : 8000 });
    } else if (route === "parent" && stage === 0) {
      this.stages.set(route, 1);
      call("exec", { yield_time_ms: 0, max_output_tokens: 256, code: [
        commandCode("Get-Content -LiteralPath fact-parent.txt", "cat fact-parent.txt"),
        commandCode("Get-ChildItem -Name", "ls"),
        commandCode("Get-Content -LiteralPath fact-parent.txt -Raw", "cat fact-parent.txt"),
        commandCode(...parentStdoutCommand),
        commandCode(...parentNonzeroCommand),
        `text(await tools.apply_patch(${JSON.stringify(editPatch)}));`,
        'await new Promise(resolve => setTimeout(resolve, 300)); text("computed 42");',
      ].join("\n") });
    } else if (route === "parent" && stage === 1) {
      if (report?.status !== "completed" || !this.requests.some((item) => item.route === "parent" && item.stage === 1 && item.report?.output?.includes("computed 42"))) {
        contractFailure = "The production JavaScript VM did not retain its actual computation for the model";
      } else {
        this.stages.set(route, 2);
        call("exec", { code: 'throw new Error("PROJECTION_SCRIPT_FAILURE");', yield_time_ms: 10000 });
      }
    } else if (route === "parent" && stage === 2) {
      if (report?.status !== "failed" || !report.error?.includes("PROJECTION_SCRIPT_FAILURE")) {
        contractFailure = "The production JavaScript VM did not retain its independent failure";
      } else {
        this.stages.set(route, 3);
        call("exec", { code: parseFailureCode, yield_time_ms: 10000 });
      }
    } else if (route === "parent" && stage === 3) {
      if (report?.status !== "failed" || !report.error?.includes("SyntaxError: Invalid or unexpected token")) {
        contractFailure = "The production JavaScript VM did not retain its actual parse failure";
      } else {
        this.stages.set(route, 4);
        call("exec", { yield_time_ms: 0, code: [
          'const a = await tools.multi_agent_v1__spawn_agent({message:"Projection A\\nPROJECTION_CHILD_A: Read fact-child-a.txt, run the specified audit commands and finish.",fork_context:false});',
          'const b = await tools.multi_agent_v1__spawn_agent({message:"Projection B\\nPROJECTION_CHILD_B: Read fact-child-b.txt and finish.",fork_context:false});',
          'text(await tools.multi_agent_v1__wait_agent({targets:[a.agent_id],timeout_ms:60000}));',
          'text(await tools.multi_agent_v1__wait_agent({targets:[b.agent_id],timeout_ms:60000}));',
        ].join("\n") });
      }
    } else if (route === "parent") {
      if (report?.status !== "completed") contractFailure = "Real nested TaskTool call did not finish";
      else content = mainFinal;
    } else if (stage === 0) {
      this.stages.set(route, 1);
      const childCode = [commandCode(`Get-Content -LiteralPath fact-${route}.txt`, `cat fact-${route}.txt`)];
      if (route === "child-a") childCode.push(
        commandCode("Get-Content -LiteralPath fact-child-a.txt -Raw", "cat fact-child-a.txt"),
        commandCode("Write-Output 'PROJECTION_CHILD_COMMAND_STDOUT'; Start-Sleep -Seconds 8", "printf '%s\\n' PROJECTION_CHILD_COMMAND_STDOUT; sleep 8"),
        commandCode(...childNonzeroCommand),
      );
      childCode.push('await new Promise(resolve => setTimeout(resolve, 300));');
      call("exec", { yield_time_ms: 0, code: childCode.join("\n") });
    } else {
      if (report?.status !== "completed") contractFailure = `${route}: real file-read code cell did not finish`;
      else {
        await new Promise<void>((resolve) => this.gates.set(route, resolve));
        content = route === "child-a" ? "PROJECTION_CHILD_A_FINAL" : "PROJECTION_CHILD_B_FINAL";
      }
    }
    if (contractFailure) {
      this.failures.push({ at: Date.now(), route, index, message: contractFailure });
      response.writeHead(400, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: { message: contractFailure, type: "projection_fixture_contract_error" } }));
      return;
    }
    response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
    const stream = (delta: Fact, finishReason: string | null) => response.write(`data: ${JSON.stringify({ id: `chatcmpl-projection-${route}-${index}`, object: "chat.completion.chunk", created: Math.floor(Date.now() / 1000), model: fixtureModel,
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
  release(route: string) { this.gates.get(route)!(); this.gates.delete(route); }
  releaseAll() { for (const release of this.gates.values()) release(); this.gates.clear(); }
  async close() { this.releaseAll(); await new Promise<void>((resolve, reject) => this.server.close((error) => error ? reject(error) : resolve())); }
}

async function availablePort() {
  const server = createPortServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

async function launch(profile: string, providerUrl: string) {
  const { ELECTRON_RUN_AS_NODE: _nodeMode, ...environment } = process.env;
  const entry = process.env.MINICODE_PROJECTION_E2E_OFFSCREEN === "1"
    ? path.join(import.meta.dirname, "fixtures/offscreen-desktop.cjs")
    : path.join(desktopRoot, "main.js");
  return electron.launch({ executablePath: electronExecutable, args: isolatedElectronArgs(entry, profile), cwd: desktopRoot,
    env: { ...environment, MINICODE_USER_DATA_DIR: profile, MINICODE_BACKEND_PORT: String(await availablePort()),
      // Exercise the current production build, including replay after restart.
      ...electronFrontendEnv(), MINICODE_DISABLE_HARDWARE_ACCELERATION: "1",
      MINICODE_SYSTEM_CONFIG_FILE: path.join(profile, "absent-system.toml"), MINICODE_REQUIREMENTS_FILE: path.join(profile, "absent-requirements.toml"),
      MINICODE_MANAGED_SETTINGS_DIR: path.join(profile, "managed"), LLM_PROVIDER: "custom", CUSTOM_API_KEY: "controlled-loopback-key",
      CUSTOM_BASE_URL: providerUrl, CUSTOM_MODEL: fixtureModel, CUSTOM_WIRE_API: "chat", CUSTOM_REASONING_EFFORT: "", CUSTOM_SMALL_FAST_MODEL: "",
      CUSTOM_RESPONSES_REASONING_SUMMARY: "off", OPENAI_API_KEY: "", OPENAI_BASE_URL: "", OPENAI_MODEL: "",
      ANTHROPIC_API_KEY: "", ANTHROPIC_BASE_URL: "", ANTHROPIC_MODEL: "" } });
}

async function isolateQaWindow(app: ElectronApplication) {
  await app.evaluate(({ BrowserWindow }) => {
    const qaWindow = BrowserWindow.getAllWindows()[0];
    qaWindow.webContents.setBackgroundThrottling(false);
    qaWindow.setIgnoreMouseEvents(true);
    qaWindow.hide();
  });
}

async function capture(app: ElectronApplication, page: Page, name: string) {
  if (process.env.MINICODE_PROJECTION_E2E_OFFSCREEN !== "1") await app.evaluate(({ BrowserWindow }) => {
      const qaWindow = BrowserWindow.getAllWindows()[0];
      if (qaWindow.isMinimized()) qaWindow.restore();
      qaWindow.showInactive();
    });
  await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  await page.evaluate(async () => {
    const transitions = document.getAnimations().filter(animation => animation.playState === "running"
      && animation.effect?.getComputedTiming().iterations !== Infinity);
    await Promise.allSettled(transitions.map(animation => animation.finished));
  });
  const png = await app.evaluate(async ({ BrowserWindow }) => (await BrowserWindow.getAllWindows()[0].capturePage()).toPNG().toString("base64"));
  await writeFile(path.join(evidenceRoot, `${name}.png`), Buffer.from(png, "base64"));
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].hide());
}

async function expectRunningProcessSweep(app: ElectronApplication, region: Locator) {
  // Native cadenced shimmer pauses while document.hidden. Present this owned QA
  // window before reading its live overlay; retain the production motion policy.
  await app.evaluate(({ BrowserWindow }) => {
    const qaWindow = BrowserWindow.getAllWindows()[0];
    if (qaWindow.isMinimized()) qaWindow.restore();
    qaWindow.showInactive();
  });
  const shimmer = region.locator(".agent-loop-timeline-group-live-title > .process-shimmer");
  await expect(shimmer).toHaveCount(1);
  await shimmer.scrollIntoViewIfNeeded();
  let observed: Fact = {};
  await expect.poll(async () => {
    observed = await shimmer.evaluate(element => {
      const sweep = element.querySelector<HTMLElement>(":scope > .process-shimmer-sweep")!;
      const highlight = sweep.querySelector<HTMLElement>(":scope > .process-shimmer-highlight")!;
      const describe = (node: HTMLElement) => {
        const style = getComputedStyle(node);
        const animation = node.getAnimations().find(item => item.playState === "running");
        const timing = animation?.effect?.getComputedTiming();
        return {
          name: style.animationName,
          duration: timing?.duration,
          iterations: timing?.iterations,
          // CSSOM may omit the default 'end' in the native steps(48, end).
          easing: style.animationTimingFunction.replace(/,\s*end\)$/, ")"),
          running: Boolean(animation),
        };
      };
      return {
        documentHidden: document.hidden,
        mediaReducedMotion: matchMedia("(prefers-reduced-motion: reduce)").matches,
        rootReducedMotion: document.documentElement.dataset.reducedMotion === "true",
        appReducedMotion: (window as any).__zustandStore.getState().reducedMotion,
        wrapperAnimationName: getComputedStyle(element.parentElement!).animationName,
        sweeping: element.hasAttribute("data-sweeping"),
        sweepAriaHidden: sweep.getAttribute("aria-hidden"),
        sweep: describe(sweep), highlight: describe(highlight),
      };
    });
    return observed;
  }, { timeout: 4500, intervals: [50, 100, 200] }).toEqual({
    documentHidden: false, mediaReducedMotion: false, rootReducedMotion: false, appReducedMotion: false,
    wrapperAnimationName: "none", sweeping: true, sweepAriaHidden: "true",
    sweep: { name: "process-shimmer-sweep", duration: 1000, iterations: 1, easing: "steps(48)", running: true },
    highlight: { name: "process-shimmer-highlight", duration: 1000, iterations: 1, easing: "steps(48)", running: true },
  });
  return observed;
}

async function attachWireEvidence(page: Page, incoming: Fact[]) {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Network.enable");
  cdp.on("Network.webSocketFrameReceived", ({ response }) => {
    if (response.opcode !== 1) return;
    const event = JSON.parse(response.payloadData);
    if (/^(subagent\.|turn\.diff\.updated$|tool_call$|tool_result$|done$|error$|agent\.run\.|command\.result$)/.test(event.type)) incoming.push(event);
  });
}

async function readAgents(page: Page): Promise<Fact[]> {
  return page.evaluate(() => (window as any).__zustandStore.getState().subagents.map((agent: any) => ({
    id: agent.id, displayName: agent.displayName, objective: agent.objective, status: agent.status,
    agentPath: agent.agentPath, startedAt: agent.startedAt, completedAt: agent.completedAt,
  })));
}

async function openSubagentsList(page: Page) {
  const summaryToggle = page.getByRole("button", { name: "切换摘要", exact: true });
  const summaryWasOpen = await summaryToggle.getAttribute("aria-pressed") === "true";
  if (!summaryWasOpen) await summaryToggle.click();
  const summary = page.locator("#thread-summary-panel");
  await expect(summary).toBeVisible();
  const toggle = summary.getByRole("button", { name: "子智能体", exact: true });
  if (await toggle.getAttribute("aria-expanded") === "false") await toggle.click();
  await summary.locator(".mc-chat-context-agent-summary").click();
  const tab = page.locator("#right-tab-subagents");
  await expect(tab).toHaveRole("tab");
  await expect(tab).toHaveAccessibleName("打开 子智能体");
  await expect(tab).toHaveAttribute("aria-selected", "true");
  await expect(page.locator("#right-panel-subagents")).toBeVisible();
  if (!summaryWasOpen && await summaryToggle.getAttribute("aria-pressed") === "true") await summaryToggle.click();
}

async function openChild(page: Page, agent: Fact) {
  await page.getByRole("button", { name: `打开子智能体任务：${agent.displayName || agent.objective}`, exact: true }).click();
  await expect(page.locator(".subagents-detail")).toBeVisible();
}

async function expectNoTransport(region: Locator) {
  await expect(region.getByText("输出", { exact: true })).toHaveCount(0);
  await expect(region.locator(".activity-cell-code-output")).toHaveCount(0);
  expect(await region.innerText()).not.toMatch(/\b(?:tool_exec|tool_wait|cell_id|output_tool_call_ids|pending_tools|is_error|output_bytes|next_cursor|more_output)\b|Script (?:completed|yielded|failed|running|terminated)/);
}

async function expectNoCodeModeFailures(region: Locator, errors: string[]) {
  await expectNoTransport(region);
  await expect(region.getByText("错误详情", { exact: true })).toHaveCount(0);
  for (const error of errors) {
    await expect(region).not.toContainText(error);
    await expect(region).not.toContainText(error.split("\n")[0]);
  }
}

function completedCommandReceipt(incoming: Fact[], command: string, exitCode: number) {
  const calls = incoming.filter(event => event.type === "tool_call" && event.name === "exec_command"
    && event.call_source?.kind === "code_mode" && event.args?.cmd === command);
  expect(calls).toHaveLength(1);
  const callId = calls[0].id;
  const results = incoming.filter(event => event.type === "tool_result" && event.id === callId);
  expect(results).toHaveLength(1);
  expect(results[0]).toMatchObject({ id: callId, exit_code: exitCode, status: "success", is_error: false });
  return { callId, command, exitCode };
}

function completedTranscriptCommandReceipt(transcript: Fact, command: string, exitCode: number) {
  expect(transcript.level).toBe("info");
  const commands = transcript.data.messages.flatMap((message: Fact) => (message.blocks ?? [])
    .filter((block: Fact) => block.type === "tool_call").map((block: Fact) => block.record))
    .filter((record: Fact) => record.name === "exec_command" && record.activityKind === "commandExecution"
      && record.args?.cmd === command);
  expect(commands).toHaveLength(1);
  expect(commands[0]).toMatchObject({ callSource: { kind: "code_mode" }, status: "success", exitCode });
  return { callId: commands[0].id, command: commands[0].args.cmd, exitCode: commands[0].exitCode };
}

function commandCellFor(region: Locator, command: string) {
  return region.locator(".exec-cell").filter({ has: region.page().getByRole("button", {
    name: `展开完整命令：${command}`, exact: true,
  }) });
}

async function expandOperationEvidence(region: Locator) {
  const selectors = ["button.agent-loop-timeline-group-title[aria-expanded=false]", ".activity-cell-main-button[aria-expanded=false]", ".exec-cell-header-button[aria-expanded=false]"];
  for (const selector of selectors) {
    const disclosures = region.locator(selector);
    while (await disclosures.count()) await test.step(`Expand ${selector} within ${region.toString()}`, async () => {
      const trigger = (await disclosures.first().elementHandle())!;
      const target = await trigger.evaluate(element => ({
        text: element.textContent,
        label: element.getAttribute("aria-label"),
        expanded: element.getAttribute("aria-expanded"),
        cellId: element.closest("[data-cell-id]")?.getAttribute("data-cell-id"),
        kind: element.closest("[data-activity-kind]")?.getAttribute("data-activity-kind"),
      }));
      const action = { at: new Date().toISOString(), region: region.toString(), selector, target };
      const actionPath = path.join(evidenceRoot, "operation-disclosure-action.local.json");
      await writeFile(actionPath, JSON.stringify({ ...action, state: "click-started" }, null, 2));
      try {
        const disclosure = await trigger.$(".mc-process-disclosure");
        expect(disclosure).not.toBeNull();
        await disclosure!.click();
        await expect.poll(() => trigger.getAttribute("aria-expanded")).toBe("true");
        await writeFile(actionPath, JSON.stringify({ ...action, state: "expanded", endedAt: new Date().toISOString() }, null, 2));
      } catch (error) {
        await writeFile(actionPath, JSON.stringify({ ...action, state: "failed", endedAt: new Date().toISOString(), error: String(error) }, null, 2));
        throw error;
      }
    });
  }
}

async function expectSimpleRealFilePatch(surface: Locator, patch: string) {
  // The same production apply_patch replaces line 1 and line 302. Both the
  // process card and the final hover must render its two genuine hunks.
  expect(patch.match(/^@@ /gm)).toHaveLength(2);
  const diff = surface.locator('.inline-diff-file[data-file-path="fact-parent.txt"]');
  await expect(diff).toHaveCount(1);
  await expect(diff).toHaveAttribute("data-hunk-separators", "simple");
  await expect(diff.locator(".inline-diff-hunk-separator")).toHaveCount(1);
  await expect(diff.locator(".inline-diff-context-toggle, .inline-diff-context-gap")).toHaveCount(0);
  await expect(diff).not.toContainText(/行未修改|unmodified lines?/);
  const added = diff.locator(".inline-diff-line-added").filter({
    has: surface.page().locator(".inline-diff-text").filter({ hasText: /^PROJECTION_FILE_PARENT=edited file bytes$/ }),
  });
  const removed = diff.locator(".inline-diff-line-removed").filter({
    has: surface.page().locator(".inline-diff-text").filter({ hasText: /^PROJECTION_FILE_PARENT=actual file bytes$/ }),
  });
  await expect(added).toHaveCount(2);
  await expect(removed).toHaveCount(2);
  await expect(added.locator(".inline-diff-number")).toHaveText(["1", "302"]);
  await expect(removed.locator(".inline-diff-number")).toHaveText(["1", "302"]);
  const separator = await diff.locator(".inline-diff-hunk-separator").evaluate(element => {
    const style = getComputedStyle(element), rule = getComputedStyle(element, "::after");
    return { text: element.textContent, ariaHidden: element.getAttribute("aria-hidden"),
      minHeight: style.minHeight, borderTopWidth: rule.borderTopWidth, borderTopStyle: rule.borderTopStyle,
      borderTopColor: rule.borderTopColor };
  });
  expect(separator.text).toBe("");
  expect(separator.ariaHidden).toBe("true");
  expect(parseFloat(separator.minHeight)).toBeGreaterThan(0);
  expect(separator.borderTopWidth).toBe("1px");
  expect(separator.borderTopStyle).toBe("solid");
  return { patch, lineNumbers: [1, 302], separator };
}

async function expectRealProcessFileChange(app: ElectronApplication, region: Locator, patch: string, phase: string) {
  const card = region.locator('.activity-cell[data-activity-kind="fileChange"] .activity-cell-change-card[data-file-path="fact-parent.txt"]');
  await expect(card).toHaveCount(1);
  await expect(card.locator(".activity-cell-change-card-title .activity-cell-file-change-stats")).toHaveText("+2-2");
  const evidence = await expectSimpleRealFilePatch(card, patch);
  const rail = await card.evaluate(element => {
    const steps = element.closest(".agent-loop-process-steps");
    if (!steps) return null;
    const body = getComputedStyle(steps), line = getComputedStyle(steps, "::before");
    return { paddingInlineStart: body.paddingInlineStart, gap: body.gap,
      content: line.content, position: line.position, top: line.top, bottom: line.bottom,
      left: line.left, borderInlineStartWidth: line.borderInlineStartWidth,
      borderInlineStartStyle: line.borderInlineStartStyle, borderInlineStartColor: line.borderInlineStartColor,
      pointerEvents: line.pointerEvents };
  });
  expect(rail).toMatchObject({ paddingInlineStart: "24px", gap: "12px", content: '""', position: "absolute",
    top: "12px", bottom: "0px", left: "8px", borderInlineStartWidth: "1px", borderInlineStartStyle: "solid", pointerEvents: "none" });
  expect(rail?.borderInlineStartColor).not.toBe("rgba(0, 0, 0, 0)");
  await card.scrollIntoViewIfNeeded();
  await capture(app, region.page(), `${phase}-real-process-file-change-simple-separator-and-rail`);
  return { ...evidence, rail };
}

type FinalTurnOwner = { conversationId: string; messageId: string; turnId: string };

async function readRealFinalTurnDiff(page: Page, owner: FinalTurnOwner) {
  const read = () => page.evaluate(owner => {
    const state = (window as any).__zustandStore.getState();
    const message = state.messages.find((item: any) => item.role === "assistant" && item.id === owner.messageId);
    if (!message?.turnDiff) return null;
    const fields = (diff: any) => ({ threadId: diff.threadId, turnId: diff.turnId, messageId: diff.messageId,
      diff: diff.diff, revision: diff.revision ?? null, toolCallId: diff.toolCallId ?? null,
      source: diff.source ?? null, deferred: diff.deferred === true, truncated: diff.truncated === true });
    const cached = state.turnDiffs[owner.conversationId];
    return { origin: "messages[done.message_id].turnDiff", conversationId: state.conversationId,
      message: { id: message.id, turnId: message.turnId, terminalStatus: message.terminalStatus,
        isStreaming: message.isStreaming === true }, turnDiff: fields(message.turnDiff),
      cachedTurnDiff: cached ? fields(cached) : null };
  }, owner);
  await expect.poll(async () => (await read())?.turnDiff.diff, { timeout: 30_000 })
    .toMatch(/^diff --git a\/fact-parent\.txt b\/fact-parent\.txt\n/);
  const actual = (await read())!;
  expect(actual.conversationId).toBe(owner.conversationId);
  expect(actual.message).toMatchObject({ id: owner.messageId, turnId: owner.turnId, terminalStatus: "completed", isStreaming: false });
  expect(actual.turnDiff).toMatchObject({ threadId: owner.conversationId, turnId: owner.turnId,
    messageId: owner.messageId, source: null, deferred: false, truncated: false });
  if (actual.cachedTurnDiff) expect(actual.cachedTurnDiff).toEqual(actual.turnDiff);
  return actual;
}

function realFilePatchHunks(patch: string) {
  const hunks: Array<{ oldStart: number; oldCount: number; newStart: number; newCount: number; lines: string[] }> = [];
  for (const line of patch.split(/\r?\n/)) {
    const header = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (header) hunks.push({ oldStart: Number(header[1]), oldCount: Number(header[2] ?? 1),
      newStart: Number(header[3]), newCount: Number(header[4] ?? 1), lines: [] });
    else if (hunks.length && /^[ +\-]/.test(line)) hunks.at(-1)!.lines.push(line);
  }
  return hunks;
}

function expectSameRealFileHunks(processPatch: string, finalTurnPatch: string) {
  const processHunks = realFilePatchHunks(processPatch), finalHunks = realFilePatchHunks(finalTurnPatch);
  expect(processHunks).toHaveLength(2);
  expect(finalHunks).toEqual(processHunks);
  expect(finalHunks.map(hunk => [hunk.oldStart, hunk.newStart])).toEqual([[1, 1], [299, 299]]);
  expect(finalHunks.map(hunk => hunk.lines.filter(line => /^[+\-]/.test(line)))).toEqual([
    ["-PROJECTION_FILE_PARENT=actual file bytes", "+PROJECTION_FILE_PARENT=edited file bytes"],
    ["-PROJECTION_FILE_PARENT=actual file bytes", "+PROJECTION_FILE_PARENT=edited file bytes"],
  ]);
  return finalHunks;
}

async function expectRealFinalFileHover(app: ElectronApplication, page: Page, patch: string, phase: string) {
  const summary = page.locator('.diff-cell').filter({ has: page.locator('.diff-cell-title').filter({ hasText: "fact-parent.txt" }) });
  await expect(summary).toHaveCount(1);
  await expect(summary.locator(".diff-cell-header-stats")).toHaveText("+2-2");
  await expect(summary.locator(".diff-file-section, .inline-diff")).toHaveCount(0);
  const header = summary.locator(".diff-cell-header-row");
  const preview = page.locator('.diff-cell-hover-preview[aria-label="fact-parent.txt"]');
  await header.scrollIntoViewIfNeeded();
  await page.mouse.move(0, 0);
  await header.hover();
  await expect(preview).toBeVisible({ timeout: 5000 });
  const hoverStats = preview.locator(".diff-cell-hover-header .diff-cell-stats");
  await expect(hoverStats.locator(".rolling-number.diff-cell-added")).toHaveAttribute("aria-label", "+2");
  await expect(hoverStats.locator(".rolling-number.diff-cell-removed")).toHaveAttribute("aria-label", "-2");
  const readRollingStats = () => hoverStats.locator(".rolling-number").evaluateAll(elements => elements.map(element => {
    const column = element.querySelector<HTMLElement>(".rolling-number-column")!;
    const window = column.querySelector<HTMLElement>(".rolling-number-window")!;
    const stack = window.querySelector<HTMLElement>(".rolling-number-stack")!;
    const clip = getComputedStyle(window), stackStyle = getComputedStyle(stack);
    return { label: element.getAttribute("aria-label"), columnCount: element.querySelectorAll(".rolling-number-column").length,
      variant: column.dataset.variant, overflowX: clip.overflowX, overflowY: clip.overflowY,
      columnHeight: column.getBoundingClientRect().height, windowHeight: window.getBoundingClientRect().height,
      lineHeight: parseFloat(stackStyle.lineHeight), transform: stack.style.transform,
      translateY: new DOMMatrixReadOnly(stackStyle.transform).m42 };
  }));
  // RollingNumber retains all ten glyphs in the DOM; the one-line clipped
  // window and translated stack, together with aria-label, define the visible value.
  await expect.poll(async () => (await readRollingStats()).map(stat =>
    Math.abs(stat.translateY + 2 * stat.lineHeight) < 0.5)).toEqual([true, true]);
  const rollingStats = await readRollingStats();
  expect(rollingStats.map(stat => stat.label)).toEqual(["+2", "-2"]);
  for (const stat of rollingStats) {
    expect(stat).toMatchObject({ columnCount: 1, variant: "diff-stat", overflowX: "hidden", overflowY: "hidden", transform: "translateY(-2lh)" });
    expect(stat.lineHeight).toBeGreaterThan(0);
    expect(stat.columnHeight).toBeCloseTo(stat.lineHeight, 1);
    expect(stat.windowHeight).toBeCloseTo(stat.lineHeight, 1);
    expect(stat.translateY).toBeCloseTo(-2 * stat.lineHeight, 1);
  }
  const evidence = await expectSimpleRealFilePatch(preview, patch);
  const geometry = await preview.evaluate(element => ({ width: element.getBoundingClientRect().width,
    headerHeight: element.querySelector('.diff-cell-hover-header')!.getBoundingClientRect().height,
    bodyMaxHeight: getComputedStyle(element.querySelector('.diff-cell-hover-scroll')!).maxHeight }));
  const anchorWidth = await summary.evaluate(element => element.closest(".diff-cell-hover-anchor")!.getBoundingClientRect().width);
  expect(geometry.width).toBeCloseTo(anchorWidth - 64, 0);
  expect(geometry.headerHeight).toBe(36);
  expect(geometry.bodyMaxHeight).toBe("384px");
  await capture(app, page, `${phase}-real-final-single-file-hover-simple-separator`);
  await preview.locator(".diff-cell-hover-header").click();
  await expect(preview).toHaveCount(0);
  await expect.poll(() => page.evaluate(() => (window as any).__zustandStore.getState().diffReview)).toMatchObject({
    selectedPath: "fact-parent.txt", diff: patch, mode: "view",
    files: [{ path: "fact-parent.txt", patch, additions: 2, deletions: 2 }],
  });
  return { ...evidence, rollingStats, geometry, anchorWidth };
}

test("CODE PROJECTION: real code VM results and child process disclosures in the production desktop", async () => {
  test.setTimeout(240_000);
  const testRoot = await mkdtemp(path.join(tmpdir(), "minicode-code-projection-"));
  const profile = path.join(testRoot, "profile"), data = path.join(profile, "data");
  const workspaceBase = process.platform === "win32" ? path.join(process.env.SystemRoot!, "Temp") : tmpdir();
  const workspace = await mkdtemp(path.join(workspaceBase, "minicode-code-projection-workspace-"));
  await mkdir(data, { recursive: true });
  await mkdir(evidenceRoot, { recursive: true });
  await writeFile(path.join(profile, "desktop-preferences.json"), JSON.stringify({ localeOverride: "zh-CN", questionNotifications: false, turnCompletionNotifications: "never" }));
  for (const name of ["parent", "child-a", "child-b"]) {
    const marker = `PROJECTION_FILE_${name.toUpperCase()}=actual file bytes\n`;
    await writeFile(path.join(workspace, `fact-${name}.txt`), name === "parent"
      ? `${marker}${Array.from({ length: 300 }, (_, index) => `REAL_FILE_PAYLOAD ${index + 1}\n`).join("")}${marker}` : marker);
  }
  await writeFile(path.join(data, "active_workspace.json"), JSON.stringify({ root: workspace }));
  await writeFile(path.join(data, "trusted_workspaces.json"), JSON.stringify({ version: 1, roots: [workspace] }));
  await writeFile(path.join(profile, "settings.json"), JSON.stringify({ agent: { code_mode_only: true, max_iterations: 30 }, memory: { enabled: false } }));
  const provider = new ProjectionProvider(), incoming: Fact[] = [], restoredIncoming: Fact[] = [], verdicts: Fact[] = [], rawArtifacts: Fact[] = [];
  const providerUrl = await provider.start();
  let app: ElectronApplication | undefined;
  try {
    app = await launch(profile, providerUrl);
    let page = await app.firstWindow();
    await isolateQaWindow(app);
    await page.emulateMedia({ reducedMotion: "no-preference" });
    await expect.poll(() => page.evaluate(() => Boolean((window as any).__zustandStore?.getState().isConnected)), { timeout: 60_000 }).toBe(true);
    expect(page.url()).toBe(pathToFileURL(frontendFile()).href);
    await attachWireEvidence(page, incoming);
    // Ordinary production actions; no message, tool, child or event is seeded.
    await page.evaluate((root) => {
      const state = (window as any).__zustandStore.getState();
      state.setWorkingDirectory(root);
      state.createConversation({ bindWorkspace: true, workspaceRoot: root, appMode: "cowork" });
    }, workspace);
    await expect.poll(() => page.evaluate(() => (window as any).__zustandStore.getState().conversationId), { timeout: 30_000 }).toBeTruthy();
    const conversationId = await page.evaluate(() => (window as any).__zustandStore.getState().conversationId);
    await expect.poll(() => page.locator('.mc-workspace-group-header').count(), { timeout: 30_000 }).toBeGreaterThan(0);
    await expect.poll(() => page.locator('.session-row-hover[data-active=true]').count()).toBeGreaterThan(0);
    await expect(page.locator('.mc-workspace-group-header[data-active=true]')).toHaveCount(0);
    await capture(app, page, "00-workspace-conversation-has-only-chat-selection");
    expect(await page.evaluate(() => (window as any).__zustandStore.getState().setPermissionMode("bypass"))).toBe(true);
    const composer = page.locator(".composer-input-region").getByRole("textbox", { name: "消息输入", exact: true });
    await composer.fill("PROJECTION_PARENT: Exercise code mode output and the child processing disclosure.");
    await composer.press("Enter");
    await expect.poll(() => incoming.some((event) => event.type === "tool_call" && event.name === "exec_command" && event.status === "running"), { timeout: 45_000 }).toBe(true);
    const runningGroup = page.locator(".agent-loop-timeline-group-work[data-group-open=true]").first();
    await expect(runningGroup).toBeVisible();
    await expect(runningGroup).toHaveAttribute("data-processing", "true");
    const groupToggle = runningGroup.locator("button.agent-loop-timeline-group-title");
    await expect(groupToggle).toHaveAttribute("aria-expanded", "false");
    await expect(groupToggle).toContainText("正在运行");
    verdicts.push({ scenario: "parent running collapsed sweep", passed: true, sweep: await expectRunningProcessSweep(app, runningGroup) });
    await capture(app, page, "00a-real-running-mixed-group-collapsed-scanning");
    await groupToggle.click();
    await expect(runningGroup).toHaveAttribute("data-processing", "true");
    verdicts.push({ scenario: "parent running expanded sweep", passed: true, sweep: await expectRunningProcessSweep(app, runningGroup) });
    const runningCommand = runningGroup.locator(".exec-cell-header-button[data-processing=true]");
    await expect(runningCommand).toBeVisible();
    expect(await runningCommand.evaluate((element) => getComputedStyle(element).animationName)).toBe("none");
    await capture(app, page, "00b-real-running-command-expanded-group-scanning");
    await expect.poll(() => incoming.some(event => event.type === "tool_call" && event.command_actions?.[0]?.type === "read" && event.command_actions[0].name === "fact-parent.txt"), { timeout: 30_000 }).toBe(true);
    await expect.poll(() => incoming.some(event => event.type === "subagent.progress" && event.transcript_delta?.events?.some((item: Fact) => item.event_type === "tool_use"
      && item.payload.tool_call?.args?.cmd?.includes("PROJECTION_CHILD_COMMAND_STDOUT"))), { timeout: 60_000 }).toBe(true);
    await openSubagentsList(page);
    const activeChildA = (await readAgents(page)).find(agent => agent.objective === "Projection A")!;
    await page.locator(".collaboration-delegated").getByRole("button", { name: `打开子智能体：${activeChildA.displayName || activeChildA.objective}`, exact: true }).click();
    await expect(page.locator(".subagents-detail")).toBeVisible();
    const activeChildGroup = page.locator('.subagents-detail .agent-loop-timeline-group-work[data-group-open=true]').first();
    await expect(activeChildGroup).toBeVisible();
    await expect(activeChildGroup.locator('.agent-loop-timeline-group-live-title')).toContainText("PROJECTION_CHILD_COMMAND_STDOUT");
    await activeChildGroup.locator('button.agent-loop-timeline-group-title').click();
    await expect(activeChildGroup).toHaveAttribute("data-processing", "true");
    verdicts.push({ scenario: "child running expanded sweep", passed: true, sweep: await expectRunningProcessSweep(app, activeChildGroup) });
    expect(await activeChildGroup.locator('.exec-cell-header-button[data-processing=true]').evaluate(element => getComputedStyle(element).animationName)).toBe("none");
    await capture(app, page, "00c-real-child-active-command-head-scanning-static-body");
    await page.getByRole("button", { name: "返回子智能体列表", exact: true }).click();
    await expect.poll(() => provider.gates.size, { timeout: 60_000 }).toBe(2);
    await expect.poll(async () => (await readAgents(page)).length, { timeout: 30_000 }).toBe(2);
    const nestedCommands = incoming.filter(event => event.type === "tool_call" && event.name === "exec_command"
      && event.call_source?.kind === "code_mode");
    expect(nestedCommands.some(event => event.command_actions?.[0]?.type === "read" && event.command_actions[0].name === "fact-parent.txt")).toBe(true);
    expect(nestedCommands.some(event => event.command_actions?.[0]?.type === "listFiles")).toBe(true);
    const editCalls = incoming.filter((event) => event.type === "tool_call" && event.name === "apply_patch" && event.call_source?.kind === "code_mode");
    expect(editCalls).toHaveLength(1);
    expect(editCalls[0].args.patch).toBe(editPatch);
    expect((await readFile(path.join(workspace, "fact-parent.txt"), "utf8")).match(/PROJECTION_FILE_PARENT=edited file bytes/g)).toHaveLength(2);
    expect(provider.requests.some((request) => request.report?.status === "running")).toBe(true);
    expect(provider.requests.some((request) => request.report?.status === "failed" && request.report.error.includes("PROJECTION_SCRIPT_FAILURE"))).toBe(true);
    expect(provider.requests.some((request) => request.report?.output?.includes("computed 42"))).toBe(true);
    const codeCallIds = new Set(incoming.filter((event) => event.type === "tool_call" && ["exec", "wait"].includes(event.name))
      .map((event) => event.id));
    const codeReceipts = incoming.filter((event) => event.type === "tool_result" && codeCallIds.has(event.id))
      .map((event) => JSON.parse(event.summary) as Fact);
    const failedCodeReceipts = codeReceipts.filter(report => report.status === "failed");
    expect(failedCodeReceipts).toHaveLength(2);
    expect(failedCodeReceipts.some(report => report.error.includes("PROJECTION_SCRIPT_FAILURE"))).toBe(true);
    const codeWrapperErrors = failedCodeReceipts.map(report => report.error as string);
    const parseCalls = incoming.filter(event => event.type === "tool_call" && event.name === "exec" && event.args?.code === parseFailureCode);
    expect(parseCalls).toHaveLength(1);
    const parseResults = incoming.filter(event => event.type === "tool_result" && event.id === parseCalls[0].id);
    expect(parseResults).toHaveLength(1);
    expect(parseResults[0]).toMatchObject({ status: "failed", is_error: true });
    const parseReceipt = JSON.parse(parseResults[0].summary) as Fact;
    expect(parseReceipt).toMatchObject({ status: "failed", output: [], output_tool_call_ids: [] });
    // The source VM has no executed frame for a rejected module. The adjacent
    // runtime exception does have one, and the provider must receive it intact.
    expect(parseReceipt.error).toBe("SyntaxError: Invalid or unexpected token");
    const runtimeFailure = failedCodeReceipts.find(report => report.error.includes("PROJECTION_SCRIPT_FAILURE"))!;
    expect(runtimeFailure.error).toMatch(/\n\s+at exec_main\.mjs:1:7$/);
    expect(provider.requests.some(request => request.route === "parent" && request.stage === 2
      && request.report?.error === runtimeFailure.error)).toBe(true);
    expect(provider.requests.some(request => request.route === "parent" && request.stage === 3
      && request.report?.error === parseReceipt.error)).toBe(true);
    expect(incoming.filter(event => event.type === "tool_call" && (event.name === "write_file" || event.name === "apply_patch" && event.args?.patch?.includes(parseFailureFile)))).toEqual([]);
    expect(await readdir(workspace)).not.toContain(parseFailureFile);
    const truncatedReports = codeReceipts.filter((report) => report?.artifact_id && report.output_preview);
    expect(truncatedReports.length).toBeGreaterThan(0);
    for (const truncated of truncatedReports) {
      expect(truncated.output_preview).toContain("truncated; full output in artifact");
      const meta = JSON.parse(await readFile(path.join(data, "artifacts", `${truncated.artifact_id}.meta.json`), "utf8"));
      const raw = JSON.parse(await readFile(path.join(data, "artifacts", `${truncated.artifact_id}.txt`), "utf8"));
      expect(meta.source).toBe("tool_exec.output");
      expect(raw.cell_id).toBe(truncated.cell_id);
      rawArtifacts.push({ artifactId: truncated.artifact_id, meta, report: raw });
      // NativeCodeHost._respond returns tool/result.value without MiniCode's
      // internal id. Verify each forwarded command via the actual Chunk ID,
      // then join the runtime id and cell back to its production tool call.
      expect(raw.output_tool_call_ids).toEqual(raw.output.map(() => ""));
      const chunks = raw.output.filter((line: string) => line.startsWith("{")).map((line: string) => JSON.parse(line))
        .filter((entry: Fact) => entry.chunk_id);
      expect(chunks.length).toBeGreaterThan(0);
      for (const chunk of chunks) {
        const receipts = incoming.filter(event => event.type === "tool_result" && event.call_source?.cell_id === raw.cell_id
          && event.summary?.startsWith(`Chunk ID: ${chunk.chunk_id}\n`));
        expect(receipts).toHaveLength(1);
        expect(receipts[0].id).toMatch(/^code_/);
        expect(receipts[0].call_source.runtime_call_id).toMatch(/^tool-/);
        expect(nestedCommands.find(event => event.id === receipts[0].id)?.call_source).toEqual(receipts[0].call_source);
      }
    }
    expect(rawArtifacts.some((artifact) => artifact.report.output.join("\n").includes("PROJECTION_FILE_PARENT=actual file bytes")
      && artifact.report.output.join("\n").includes("REAL_FILE_PAYLOAD"))).toBe(true);
    const toolHistory = await page.evaluate(() => (window as any).__zustandStore.getState().messages.flatMap((message: any) => (message.blocks || [])
      .filter((block: any) => block.type === "tool_call").map((block: any) => block.record)));
    const editHistory = toolHistory.filter((record: Fact) => record.name === "apply_patch");
    expect(editHistory).toHaveLength(1);
    expect(editHistory[0]).toMatchObject({ id: editCalls[0].id, activityKind: "fileChange", status: "success", diff: { plus: 2, minus: 2 } });
    const editReceipts = incoming.filter(event => event.type === "tool_result" && event.id === editCalls[0].id);
    expect(editReceipts).toHaveLength(1);
    // Per-file bytes survive unchanged; record.diff.patch is only a merged display string.
    const productionEditPatch = editReceipts[0].diff?.files?.find((file: Fact) => file.path === "fact-parent.txt")?.patch;
    const recordedProcessPatch = editHistory[0].diff?.files?.find((file: Fact) => file.path === "fact-parent.txt")?.patch;
    expect(typeof productionEditPatch).toBe("string");
    expect(recordedProcessPatch).toBe(productionEditPatch);
    expect(productionEditPatch).toMatch(/^--- a\/fact-parent\.txt\n\+\+\+ b\/fact-parent\.txt\n/);
    expect(productionEditPatch.endsWith("\n")).toBe(true);
    expect(productionEditPatch.match(/^@@ /gm)).toHaveLength(2);
    await writeFile(path.join(evidenceRoot, "production-edit-file-patch.local.diff"), productionEditPatch);
    for (const artifact of rawArtifacts) expect(toolHistory.some((record: Fact) => record.artifactId === artifact.artifactId)).toBe(true);
    expect(toolHistory.find((record: Fact) => record.id === parseCalls[0].id)).toMatchObject({
      name: "exec", status: "failed", args: { code: parseFailureCode }, summary: parseResults[0].summary,
    });
    const failedCodeHistory = toolHistory.filter((record: Fact) => ["exec", "wait"].includes(record.name) && record.status === "failed");
    expect(failedCodeHistory).toHaveLength(2);
    const mainProcess = page.locator(".chat-turn-process").filter({ hasNot: page.locator(".subagents-detail") }).first();
    await expect(mainProcess).toHaveAttribute("data-collapsed", "false");
    await expectNoCodeModeFailures(mainProcess, codeWrapperErrors);
    await expandOperationEvidence(mainProcess);
    await expectNoCodeModeFailures(mainProcess, codeWrapperErrors);
    verdicts.push({ scenario: "one real apply_patch supplies a two-hunk process patch with a simple separator and native step rail", passed: true,
      callId: editCalls[0].id, evidence: await expectRealProcessFileChange(app, mainProcess, productionEditPatch, "00e") });
    await expect(page.locator(".diff-cell-file-path").filter({ hasText: parseFailureFile })).toHaveCount(0);
    await mainProcess.locator('.exec-cell[data-activity-kind=fileRead] .exec-cell-header-button').first().scrollIntoViewIfNeeded();
    await capture(app, page, "00d-real-code-mode-failures-without-ui-rows");
    await expect(mainProcess).toContainText("fact-parent.txt");
    await expect(mainProcess.getByRole("region", { name: "命令输出", exact: true }).filter({ hasText: "PROJECTION_COMMAND_STDOUT" })).toHaveCount(1);
    await expect(mainProcess.locator('.exec-cell[data-activity-kind=fileRead] .exec-cell-header-button')).toContainText(["fact-parent.txt", "fact-parent.txt"]);
    const readDisclosureGap = await mainProcess.locator('.exec-cell[data-activity-kind=fileRead]').first().evaluate(element => {
      const target = element.querySelector('.exec-cell-command-preview')!.getBoundingClientRect();
      const disclosure = element.querySelector('.exec-cell-toggle')!.getBoundingClientRect();
      return disclosure.left - target.right;
    });
    expect(readDisclosureGap).toBeLessThan(16);
    const parentNonzeroReceipt = completedCommandReceipt(incoming, hostShellCommand(...parentNonzeroCommand), 7);
    const parentStdoutReceipt = completedCommandReceipt(incoming, hostShellCommand(...parentStdoutCommand), 0);
    const parentNonzeroCell = commandCellFor(mainProcess, parentNonzeroReceipt.command);
    const parentStdoutCell = commandCellFor(mainProcess, parentStdoutReceipt.command);
    await expect(parentNonzeroCell).toHaveCount(1);
    await expect(parentStdoutCell).toHaveCount(1);
    // Tool receipts succeed independently; the command item retains its exit status.
    await expect(parentNonzeroCell).toHaveAttribute("data-status", "failed");
    await expect(parentStdoutCell).toHaveAttribute("data-status", "success");
    await expect(parentNonzeroCell.locator('.exec-cell-header-button')).not.toContainText("失败");
    await expect(parentNonzeroCell.locator('.exec-cell-output-pre')).toContainText("PROJECTION_COMMAND_STDERR");
    await expect(parentNonzeroCell.locator('.exec-cell-output-status')).toHaveText("退出码 7");
    expect(await parentNonzeroCell.locator('.exec-cell-title').evaluate(element => getComputedStyle(element).color))
      .toBe(await parentStdoutCell.locator('.exec-cell-title').evaluate(element => getComputedStyle(element).color));
    await expect(mainProcess.locator(".exec-cell-header-button[data-processing=true]")).toHaveCount(0);
    expect(await mainProcess.locator(".exec-cell-header-button").first().evaluate((element) => getComputedStyle(element).animationName)).toBe("none");
    await expect(mainProcess).not.toContainText("computed 42");
    await expectNoCodeModeFailures(mainProcess, codeWrapperErrors);
    await capture(app, page, "01-real-leaf-evidence-without-code-mode-wrapper");
    verdicts.push({ scenario: "real read survives truncated forwarding; computation and original VM errors remain in model wire and artifacts/history without code-mode UI rows", passed: true, toolHistory, failedCodeReceipts });
    await parentNonzeroCell.scrollIntoViewIfNeeded();
    await capture(app, page, "01a-real-command-failure-without-wrapper-error");
    verdicts.push({ scenario: "real command exit 7 remains visible; original parse failure stays in canonical/model/history records without a UI row; invalid patch never starts", passed: true, callId: parseCalls[0].id, parseReceipt });
    await openSubagentsList(page);
    const liveAgents = await readAgents(page);
    const workerA = liveAgents.find((agent) => agent.objective === "Projection A")!;
    const workerB = liveAgents.find((agent) => agent.objective === "Projection B")!;
    expect(workerA.status).toBe("running");
    expect(workerB.status).toBe("running");
    await openChild(page, workerA);
    const childAProcess = page.locator(".subagents-detail").getByRole("region", { name: "Agent 处理进度", exact: true });
    await expect(childAProcess).toHaveCount(1);
    await expect(childAProcess).toHaveAttribute("data-collapsed", "false");
    await expandOperationEvidence(childAProcess);
    await expect(childAProcess).toContainText("fact-child-a.txt");
    await expect(childAProcess.locator('.exec-cell[data-activity-kind=fileRead] .exec-cell-header-button')).toContainText(["fact-child-a.txt", "fact-child-a.txt"]);
    const initialChildTranscripts = incoming.filter(event => event.type === "command.result"
      && event.command === "subagent.transcript" && event.data?.subagent_id === workerA.id
      && event.data?.conversation_id === conversationId);
    expect(initialChildTranscripts.length).toBeGreaterThan(0);
    const initialChildTranscript = initialChildTranscripts.reduce((current, snapshot) =>
      snapshot.data.seq > current.data.seq ? snapshot : current);
    const childNonzeroReceipt = completedTranscriptCommandReceipt(initialChildTranscript, hostShellCommand(...childNonzeroCommand), 7);
    const childNonzeroCell = commandCellFor(childAProcess, childNonzeroReceipt.command);
    await expect(childNonzeroCell).toHaveCount(1);
    await expect(childNonzeroCell).toHaveAttribute("data-status", "failed");
    await expect(childNonzeroCell.locator('.exec-cell-header-button')).not.toContainText("失败");
    await expect(childNonzeroCell.locator('.exec-cell-output-pre')).toContainText("PROJECTION_CHILD_COMMAND_STDERR");
    await expect(childNonzeroCell.locator('.exec-cell-output-status')).toHaveText("退出码 7");
    await expectNoTransport(childAProcess);
    await childAProcess.getByRole("button", { name: "收起处理步骤", exact: true }).click();
    await expect(childAProcess).toHaveAttribute("data-collapsed", "true");
    await expect(childAProcess).not.toContainText("fact-child-a.txt");
    await capture(app, page, "02-running-child-manually-collapsed");
    provider.release("child-a");
    await expect(page.locator(".subagents-detail")).toContainText("PROJECTION_CHILD_A_FINAL", { timeout: 30_000 });
    await expect(childAProcess).toHaveAttribute("data-collapsed", "true");
    await expect(childAProcess.getByRole("button", { name: "展开处理步骤", exact: true })).toHaveAttribute("aria-expanded", "false");
    await capture(app, page, "03-child-completion-preserves-manual-collapse");
    verdicts.push({ scenario: "running child can manually collapse and completion preserves that choice", passed: true, agent: workerA });
    await page.getByRole("button", { name: "返回子智能体列表", exact: true }).click();
    provider.release("child-b");
    await expect.poll(() => page.evaluate((marker) => (window as any).__zustandStore.getState().messages.some((message: any) => message.role === "assistant" && message.content.includes(marker)), mainFinal), { timeout: 60_000 }).toBe(true);
    await expect.poll(() => page.evaluate(() => (window as any).__zustandStore.getState().isStreaming), { timeout: 30_000 }).toBe(false);
    const finalDoneEvents = incoming.filter(event => event.type === "done" && event.conversation_id === conversationId);
    expect(finalDoneEvents).toHaveLength(1);
    const finalOwner = { conversationId, messageId: finalDoneEvents[0].message_id, turnId: finalDoneEvents[0].turn_id };
    // done seals the owner. The separately emitted turn.diff.updated is retained
    // on the real message, then restored from metadata.turn_diff after restart.
    const finalTurnSnapshot = await readRealFinalTurnDiff(page, finalOwner);
    const finalTurnEvents = incoming.filter(event => event.type === "turn.diff.updated"
      && event.conversation_id === conversationId && event.message_id === finalOwner.messageId && event.turn_id === finalOwner.turnId);
    expect(finalTurnEvents.length).toBeGreaterThan(0);
    const finalTurnEvent = finalTurnEvents.at(-1)!;
    const productionFinalTurnPatch = finalTurnSnapshot.turnDiff.diff;
    expect(productionFinalTurnPatch).toBe(finalTurnEvent.diff);
    expect(finalTurnSnapshot.turnDiff.revision).toBe(finalTurnEvent.revision);
    expect(finalTurnSnapshot.turnDiff.toolCallId).toBe(editCalls[0].id);
    expect(finalTurnSnapshot.turnDiff.source).toBe(finalTurnEvent.source ?? null);
    expect(productionFinalTurnPatch).toMatch(/^diff --git a\/fact-parent\.txt b\/fact-parent\.txt\nindex [0-9a-f]{40}\.\.[0-9a-f]{40}\n/);
    expect(productionFinalTurnPatch.endsWith("\n")).toBe(true);
    expect(productionFinalTurnPatch).not.toBe(productionEditPatch);
    const matchingHunks = expectSameRealFileHunks(productionEditPatch, productionFinalTurnPatch);
    await writeFile(path.join(evidenceRoot, "production-final-turn-patch.local.diff"), productionFinalTurnPatch);
    await writeFile(path.join(evidenceRoot, "actual-patch-owners.local.json"), JSON.stringify({
      process: { origin: "tool_result.diff.files[path=fact-parent.txt].patch", callId: editCalls[0].id,
        patch: productionEditPatch, recordedProcessPatch }, finalOwner, finalTurnSnapshot, finalTurnEvent, matchingHunks,
    }, null, 2));
    verdicts.push({ scenario: "the real single-file final summary has no duplicate row and its hover opens the exact canonical turn patch", passed: true,
      finalOwner, finalTurnSnapshot, matchingHunks, evidence: await expectRealFinalFileHover(app, page, productionFinalTurnPatch, "03a") });
    const completedSummary = page.locator('.diff-cell').filter({ has: page.locator('.diff-cell-title').filter({ hasText: "fact-parent.txt" }) });
    // Completion can auto-select the review. Start from the retained child tab
    // so the header must reopen the diff even at the narrowest chat width.
    await page.locator("#right-tab-subagents").click();
    await expect(page.locator("#right-panel-subagents")).toBeVisible();
    await expect(page.locator(".mc-diff-panel")).toBeHidden();
    const headerReview = completedSummary.getByRole("button", { name: "查看这一轮的变更", exact: true });
    await headerReview.scrollIntoViewIfNeeded();
    // The centre of the backing button can be underneath the Undo action.
    // Check the visible file tile and use a real pointer click there.
    const point = await headerReview.evaluate(button => {
      const box = button.getBoundingClientRect();
      const tile = button.parentElement!.querySelector(".diff-cell-icon-tile")!.getBoundingClientRect();
      const x = tile.x + tile.width / 2, y = tile.y + tile.height / 2;
      return { hit: document.elementFromPoint(x, y) === button, x: x - box.x, y: y - box.y };
    });
    expect(point.hit).toBe(true);
    await headerReview.click({ position: { x: point.x, y: point.y } });
    expect((await readFile(path.join(workspace, "fact-parent.txt"), "utf8")).match(/PROJECTION_FILE_PARENT=edited file bytes/g)).toHaveLength(2);
    await expect.poll(() => page.evaluate(() => (window as any).__zustandStore.getState().diffReview?.diff), { timeout: 30_000 }).toBe(productionFinalTurnPatch);
    await expect.poll(() => page.evaluate(() => (window as any).__zustandStore.getState().rightStackTab), { timeout: 30_000 }).toBe("diff");
    const diffPanel = page.locator(".mc-diff-panel");
    await expect(diffPanel).toBeVisible({ timeout: 30_000 });
    const renderedFile = diffPanel.locator('.mc-diff-file-section[data-path="fact-parent.txt"]');
    await expect(renderedFile).toHaveAttribute("data-open", "true");
    const addedLine = renderedFile.locator(".mc-diff-code-row").filter({
      has: page.locator("[data-diff-text]").filter({ hasText: /^PROJECTION_FILE_PARENT=edited file bytes$/ }),
    });
    await expect(addedLine).toHaveCount(2);
    await expect(addedLine.locator(".mc-diff-code-sign")).toHaveText(["+", "+"]);
    await expect(addedLine.locator(".mc-diff-line-gutter")).toHaveText(["1", "302"]);
    await addedLine.first().scrollIntoViewIfNeeded();
    await expect(addedLine.first()).toBeVisible();
    await expect(page.getByLabel("正在加载Diff面板", { exact: true })).toHaveCount(0);
    await capture(app, page, "03b-real-edit-file-patch-opened");
    verdicts.push({ scenario: "real edit diff is rendered with both added bytes, plus markers and source lines 1/302 before screenshot; no loading skeleton", passed: true });
    await openSubagentsList(page);
    await openChild(page, workerB);
    const childBProcess = page.locator(".subagents-detail").getByRole("region", { name: "Agent 处理进度", exact: true });
    await expect(page.locator(".subagents-detail")).toContainText("PROJECTION_CHILD_B_FINAL", { timeout: 30_000 });
    await expect(childBProcess).toHaveAttribute("data-collapsed", "true");
    await expect(childBProcess).not.toContainText("fact-child-b.txt");
    await capture(app, page, "04-complete-child-first-open-is-collapsed");
    await childBProcess.getByRole("button", { name: "展开处理步骤", exact: true }).click();
    await expect(childBProcess).toHaveAttribute("data-collapsed", "false");
    await expectNoTransport(childBProcess);
    await expandOperationEvidence(childBProcess);
    await expect(childBProcess).toContainText("fact-child-b.txt");
    await expect(childBProcess).toContainText("PROJECTION_FILE_CHILD-B=actual file bytes");
    await expectNoTransport(childBProcess);
    await page.getByRole("button", { name: "返回子智能体列表", exact: true }).click();
    await openChild(page, workerB);
    await expect(childBProcess).toHaveAttribute("data-collapsed", "false");
    await capture(app, page, "05-complete-child-explicit-reading-choice-retained");
    verdicts.push({ scenario: "completed child first opens folded; real evidence expands and the reading choice survives returning", passed: true, agent: workerB });
    await app.close();
    app = undefined;
    app = await launch(profile, providerUrl);
    page = await app.firstWindow();
    await attachWireEvidence(page, restoredIncoming);
    await isolateQaWindow(app);
    await page.emulateMedia({ reducedMotion: "no-preference" });
    await expect.poll(() => page.evaluate(() => Boolean((window as any).__zustandStore?.getState().isConnected)), { timeout: 60_000 }).toBe(true);
    await expect.poll(() => page.evaluate(() => (window as any).__zustandStore.getState().conversationId), { timeout: 30_000 }).toBe(conversationId);
    await expect.poll(async () => (await readAgents(page)).length, { timeout: 30_000 }).toBe(2);
    await openSubagentsList(page);
    const restoredMainProcess = page.locator(".chat-turn-process").filter({ hasNot: page.locator(".subagents-detail") }).first();
    await expect(restoredMainProcess).toHaveAttribute("data-collapsed", "true");
    await restoredMainProcess.getByRole("button", { name: "展开处理步骤", exact: true }).click();
    await restoredMainProcess.locator(".collaboration-delegated").getByRole("button", { name: `打开子智能体：${workerB.displayName || workerB.objective}`, exact: true }).click();
    const restoredProcess = page.locator(".subagents-detail").getByRole("region", { name: "Agent 处理进度", exact: true });
    await expect(page.locator(".subagents-detail")).toContainText("PROJECTION_CHILD_B_FINAL", { timeout: 30_000 });
    await expect(restoredProcess).toHaveAttribute("data-collapsed", "true");
    await restoredProcess.getByRole("button", { name: "展开处理步骤", exact: true }).click();
    await expandOperationEvidence(restoredProcess);
    await expect(restoredProcess).toContainText("fact-child-b.txt");
    await expectNoTransport(restoredProcess);
    await capture(app, page, "06-durable-child-replay-folding-and-real-leaf");
    await page.getByRole("button", { name: "返回子智能体列表", exact: true }).click();
    await openChild(page, workerA);
    const restoredAProcess = page.locator(".subagents-detail").getByRole("region", { name: "Agent 处理进度", exact: true });
    await restoredAProcess.getByRole("button", { name: "展开处理步骤", exact: true }).click();
    await expandOperationEvidence(restoredAProcess);
    await expect(restoredAProcess.locator('.exec-cell[data-activity-kind=fileRead] .exec-cell-header-button')).toContainText(["fact-child-a.txt", "fact-child-a.txt"]);
    const restoredReplies = () => restoredIncoming.filter(event => event.type === "command.result"
      && event.command === "subagent.transcript" && event.data?.subagent_id === workerA.id
      && event.data?.conversation_id === conversationId);
    await expect.poll(restoredReplies).toHaveLength(1);
    const restoredTranscript = restoredReplies()[0];
    const restoredNonzeroReceipt = completedTranscriptCommandReceipt(restoredTranscript, childNonzeroReceipt.command, 7);
    expect(restoredNonzeroReceipt.callId).toBe(childNonzeroReceipt.callId);
    const restoredNonzeroCell = commandCellFor(restoredAProcess, restoredNonzeroReceipt.command);
    await expect(restoredNonzeroCell).toHaveCount(1);
    await expect(restoredNonzeroCell).toHaveAttribute("data-status", "failed");
    await expect(restoredNonzeroCell.locator('.exec-cell-header-button')).not.toContainText("失败");
    await expect(restoredNonzeroCell.locator('.exec-cell-output-pre')).toContainText("PROJECTION_CHILD_COMMAND_STDERR");
    await expect(restoredNonzeroCell.locator('.exec-cell-output-status')).toHaveText("退出码 7");
    await expectNoTransport(restoredAProcess);
    await capture(app, page, "07-durable-child-read-action-and-real-failure-details");
    await page.getByRole("button", { name: "返回子智能体列表", exact: true }).click();
    const restoredToolHistory = await page.evaluate(() => (window as any).__zustandStore.getState().messages.flatMap((message: any) => (message.blocks || [])
      .filter((block: any) => block.type === "tool_call").map((block: any) => block.record)));
    expect(restoredToolHistory.find((record: Fact) => record.id === parseCalls[0].id)).toMatchObject({
      name: "exec", status: "failed", args: { code: parseFailureCode }, summary: parseResults[0].summary,
    });
    for (const record of failedCodeHistory) expect(restoredToolHistory.find((restored: Fact) => restored.id === record.id)).toMatchObject({
      name: record.name, status: record.status, args: record.args, summary: record.summary,
    });
    expect(restoredToolHistory.filter((record: Fact) => (record.name === "write_file" || record.name === "apply_patch" && record.args?.patch?.includes(parseFailureFile)))).toEqual([]);
    expect(await readdir(workspace)).not.toContain(parseFailureFile);
    await expandOperationEvidence(restoredMainProcess);
    await expectNoCodeModeFailures(restoredMainProcess, codeWrapperErrors);
    expect(restoredToolHistory.find((record: Fact) => record.id === editCalls[0].id)).toMatchObject({
      name: "apply_patch", activityKind: "fileChange", status: "success", diff: editHistory[0].diff,
    });
    const restoredProcessPatch = restoredToolHistory.find((record: Fact) => record.id === editCalls[0].id)
      .diff.files.find((file: Fact) => file.path === "fact-parent.txt").patch;
    expect(restoredProcessPatch).toBe(productionEditPatch);
    verdicts.push({ scenario: "production restart restores the exact apply_patch per-file patch, process separator and step rail", passed: true,
      evidence: await expectRealProcessFileChange(app, restoredMainProcess, restoredProcessPatch, "07a") });
    const restoredFinalTurnSnapshot = await readRealFinalTurnDiff(page, finalOwner);
    expect(restoredFinalTurnSnapshot.turnDiff).toEqual(finalTurnSnapshot.turnDiff);
    const restoredFinalTurnPatch = restoredFinalTurnSnapshot.turnDiff.diff;
    const restoredHunks = expectSameRealFileHunks(restoredProcessPatch, restoredFinalTurnPatch);
    await writeFile(path.join(evidenceRoot, "restored-patch-owners.local.json"), JSON.stringify({
      process: { callId: editCalls[0].id, patch: restoredProcessPatch }, finalOwner, restoredFinalTurnSnapshot, restoredHunks,
    }, null, 2));
    verdicts.push({ scenario: "production restart restores the independently owned canonical final turn patch and single-file hover review", passed: true,
      finalOwner, restoredFinalTurnSnapshot, restoredHunks,
      evidence: await expectRealFinalFileHover(app, page, restoredFinalTurnPatch, "07b") });
    const restoredParentNonzeroCell = commandCellFor(restoredMainProcess, parentNonzeroReceipt.command);
    await expect(restoredParentNonzeroCell).toHaveCount(1);
    await expect(restoredParentNonzeroCell).toHaveAttribute("data-status", "failed");
    await expect(restoredParentNonzeroCell.locator('.exec-cell-header-button')).not.toContainText("失败");
    await expect(restoredParentNonzeroCell.locator('.exec-cell-output-pre')).toContainText("PROJECTION_COMMAND_STDERR");
    await expect(restoredParentNonzeroCell.locator('.exec-cell-output-status')).toHaveText("退出码 7");
    await restoredParentNonzeroCell.scrollIntoViewIfNeeded();
    await capture(app, page, "08-durable-code-mode-failures-without-ui-rows");
    verdicts.push({ scenario: "production restart retains original failed code calls with syntax diagnostic and runtime stack in raw history without UI wrapper rows or an unstarted write; real command failure remains visible", passed: true, callId: parseCalls[0].id, parseReceipt });
    expect(incoming.filter(event => ["diff.git_working_tree", "diff.git_staged"].includes(event.command) && event.level === "error")).toEqual([]);
    expect(provider.failures).toEqual([]);
    expect(provider.requests.filter((request) => ["parent", "child-a", "child-b"].includes(request.route)).every((request) => ["read_file", "task", "exec_command", "apply_patch", "multi_agent_v1__spawn_agent"].every(name => !request.tools.includes(name)))).toBe(true);
    verdicts.push({ scenario: "production desktop restart restores genuine child transcript with completed process folded", passed: true, conversationId });
  } finally {
    provider.releaseAll();
    if (app) await app.close();
    await provider.close();
    await writeFile(path.join(evidenceRoot, "code-projection-evidence.json"), JSON.stringify({ environment: "CONTROLLED model service; production built Electron/frontend, backend, JavaScript VM, nested tools, children, WebSocket and durable transcript; no store/event fixtures", testRoot, workspace, verdicts, providerRequests: provider.requests, fixtureFailures: provider.failures, rawArtifacts, incomingEvents: incoming, restoredIncomingEvents: restoredIncoming }, null, 2));
  }
});
