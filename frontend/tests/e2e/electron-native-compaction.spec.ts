import { expect } from "@playwright/test";
import { readFile, unlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import path from "node:path";
import { test as base } from "./fixtures/desktop-session";
import { pythonExecutable } from "./fixtures/electron";

const test = base.extend<{ apiProbe: { url: string; requests: string[] } }>({
  apiProbe: async ({}, use) => {
    const requests: string[] = [];
    const server = createServer((request, response) => {
      request.resume();
      if (request.method === "POST") requests.push(request.url || "");
      response.writeHead(401, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ error: { message: "Unexpected API fallback" } }));
    });
    await new Promise<void>((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
    try {
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Missing API probe address");
      await use({ url: "http://127.0.0.1:" + address.port + "/v1", requests });
    } finally {
      await new Promise<void>(resolve => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
    }
  },
});

// A real stdio ACP peer. Only the external CLI is replaced. Desktop settings,
// provider selection, the WebSocket, the backend and persistence are live.
const agent = String.raw`
import json, os, sys
from pathlib import Path
if "acp" not in sys.argv:
    sys.exit(0)
root = Path(__file__).parent
def send(**frame):
    print(json.dumps({"jsonrpc": "2.0", **frame}), flush=True)
def update(**value):
    send(method="session/update", params={"sessionId": sid, "update": value})
for line in sys.stdin:
    request = json.loads(line)
    method, params = request["method"], request.get("params", {})
    if "id" not in request:
        continue
    sid = params.get("sessionId", "thread-" + str(os.getpid()))
    text = "".join(p.get("text", "") for p in params.get("prompt", []))
    with (root / "acp.jsonl").open("a") as log:
        print(json.dumps([method, sid, text == "/compact"]), file=log)
    result = {}
    if method == "initialize":
        result = {"protocolVersion": 1, "agentInfo": {"name": "local", "version": "1.5.0"},
                  "agentCapabilities": {"loadSession": True}}
    elif method == "authenticate":
        assert params["methodId"] == "oauth-personal"
    elif method in ("session/new", "session/load"):
        if method == "session/load" and (root / "reject-load").exists():
            (root / "reject-load").unlink()
            send(id=request["id"], error={"code": -32002, "message": "ACP_SESSION_LOAD_UNAVAILABLE"})
            continue
        available = [] if (root / "unsupported").exists() else [{"name": "compact", "description": "Compact"}]
        update(sessionUpdate="available_commands_update", availableCommands=available)
        result = {"sessionId": sid, "models": {"currentModelId": "gemini-4-neon", "availableModels": [
            {"modelId": "gemini-4-neon", "name": "Gemini Neon (High)"},
            {"modelId": "gemini-4-neon-low", "name": "Gemini Neon (Low)"}]}}
    elif method == "session/prompt":
        if text == "/compact" and (root / "reject-compact").exists():
            (root / "reject-compact").unlink()
            send(id=request["id"], error={"code": -32002, "message": "HTTP 401 private native diagnostic"})
            continue
        if text != "/compact":
            reply = "原会话仍可继续" if "继续" in text else "这是第一个回复"
            if "交接重试" in text:
                assert "这是第一个回复" in text and "原会话仍可继续" in text
                assert text.count("交接重试") == 1
                reply = "保留的上下文已交接"
            elif "交接后继续" in text:
                assert "这是第一个回复" not in text
                reply = "已从新会话继续"
            elif "两次压缩之间" in text:
                reply = "本轮独立回复"
            update(sessionUpdate="agent_message_chunk", content={"type": "text", "text": reply})
        result = {"stopReason": "end_turn"}
    else:
        raise AssertionError(method)
    send(id=request["id"], result=result)
`;

test("Antigravity compacts only on the original account and keeps the chat usable without /compact", async ({ desktop, apiProbe }, info) => {
  test.skip(process.platform === "win32", "The local ACP peer uses an executable shebang");
  test.setTimeout(120_000);
  const { page, profile } = desktop;
  page.setDefaultTimeout(9_000);
  const binary = path.join(profile, "local-agy");
  await writeFile(binary, "#!" + pythonExecutable() + "\n" + agent, { mode: 0o700 });
  const calls = async (): Promise<[string, string, boolean][]> =>
    (await readFile(path.join(profile, "acp.jsonl"), "utf8")).trim().split("\n").map(line => JSON.parse(line));
  await page.waitForFunction(() => (window as any).__zustandStore.getState().composerDraftsReady);
  await page.keyboard.press("ControlOrMeta+,");
  await page.locator("#settings-search").fill("模型与账号");
  await page.locator(".settings-search-results").getByRole("button", { name: "模型与账号", exact: true }).click();
  await page.getByRole("button", { name: /^添加官方智能体账号/ }).click();
  await page.getByRole("option", { name: /^Antigravity\b/ }).click();
  const account = page.getByRole("region", { name: "Antigravity", exact: true });
  await account.getByRole("button", { name: "编辑", exact: true }).click();
  await account.getByLabel("可执行文件路径").fill(binary);
  await account.getByRole("button", { name: "保存", exact: true }).click();
  await page.getByRole("dialog", { name: /确认修改可执行程序配置/ }).getByRole("button", { name: /确认(并)?保存/ }).click();
  await account.getByRole("button", { name: "验证连接", exact: true }).click();
  await expect(account.getByText("已登录", { exact: true })).toBeVisible({ timeout: 15_000 });
  await page.getByTestId("models-accounts-back-btn").click();
  await page.getByRole("link", { name: "返回应用", exact: true }).click();
  const trigger = page.locator(".composer-model-select:visible").first();
  await trigger.click();
  const views = page.locator(".composer-model-views");
  if (await views.getAttribute("data-view") === "simple") await views.locator(".composer-model-view-toggle").click();
  await page.locator(".composer-model-official-group button").filter({ hasText: "Gemini Neon" }).click();
  await expect(trigger).toHaveAccessibleName("模型与推理强度：Gemini Neon，高");
  await page.keyboard.press("Escape");
  const composer = page.getByRole("textbox", { name: "消息输入", exact: true });
  const send = async (text: string) => {
    await composer.fill(text);
    if (text === "/compact") await expect(page.getByRole("option").filter({ hasText: /压缩|优化|\/compact/ }).first()).toBeVisible();
    await composer.press("Enter");
  };
  const reply = async (text: string) => {
    await expect(page.locator(".assistant-cell-wrap").filter({ hasText: text })).toBeVisible({ timeout: 15_000 });
    await page.waitForFunction(() => !(window as any).__zustandStore.getState().isStreaming);
  };
  await send("你好");
  await reply("这是第一个回复");
  const first = await calls();
  const owner = first.find(([method]) => method === "session/prompt")![1];
  await send("/compact");
  const complete = page.locator(".context-compaction-cell").filter({ hasText: /已压缩|已优化/ });
  await expect(complete).toHaveCount(1, { timeout: 15_000 });
  const after = await calls();
  expect(after.slice(first.length).filter(([method]) => method.startsWith("session/"))).toEqual([
    ["session/load", owner, false], ["session/prompt", owner, true],
  ]);
  await page.screenshot({ path: info.outputPath("native-complete.png") });
  await writeFile(path.join(profile, "unsupported"), "");
  await send("/compact");
  await expect(page.getByText(/当前连接不支持手动压缩/).first()).toBeVisible({ timeout: 15_000 });
  expect((await calls()).slice(after.length).filter(([method]) => method.startsWith("session/"))).toEqual([
    ["session/load", owner, false],
  ]);
  await expect(page.getByText(/HTTP 401|模型鉴权失败/)).toHaveCount(0);
  await expect(page.getByText(/优化已中断|压缩已中断|压缩失败/)).toHaveCount(0);
  await expect(page.locator(".context-compaction-cell")).toHaveCount(1);
  await expect(page.locator(".mc-sidebar-left .mc-session-status-error")).toHaveCount(0);
  await page.screenshot({ path: info.outputPath("native-managed.png") });
  await send("继续");
  await reply("原会话仍可继续");
  expect((await calls()).filter(([method]) => method === "session/prompt")).toEqual([
    ["session/prompt", owner, false], ["session/prompt", owner, true], ["session/prompt", owner, false],
  ]);
  await expect(complete).toHaveCount(1);
  await unlink(path.join(profile, "unsupported"));
  // Observe model traffic from the Python backend, not just renderer fetches.
  const settingsPath = path.join(profile, "settings.json");
  const settings = await readFile(settingsPath, "utf8").then(text => JSON.parse(text)).catch(error => {
    if (error.code === "ENOENT") return {};
    throw error;
  });
  await writeFile(settingsPath, JSON.stringify({ ...settings, llm: { provider: "custom", custom: {
    base_url: apiProbe.url, api_key: "isolated-probe", model: "api-probe", available_models: ["api-probe"],
    wire_api: "responses", proxy_mode: "direct",
  } } }));
  const reopened = await desktop.restart();
  await reopened.locator(".mc-sidebar-left [data-thread-title]").filter({ hasText: "你好" }).first().click();
  await expect(reopened.locator(".assistant-cell-wrap").filter({ hasText: "原会话仍可继续" })).toBeVisible();
  const restored = reopened.locator(".context-compaction-cell").filter({ hasText: /已压缩|已优化/ });
  await expect(restored).toHaveCount(1);
  const input = reopened.getByRole("textbox", { name: "消息输入", exact: true });
  await input.fill("/compact");
  await input.press("Enter");
  await expect(restored).toHaveCount(2, { timeout: 15_000 });
  expect((await calls()).filter(([method]) => method === "session/prompt").slice(3)).toEqual([
    ["session/prompt", owner, true],
  ]);
  await expect(reopened.locator(".mc-sidebar-left .mc-session-status-error")).toHaveCount(0);
  await reopened.screenshot({ path: info.outputPath("native-restarted.png") });

  const conversation = () => reopened.evaluate(() => (window as any).__zustandStore.getState().conversationId);
  const chat = await conversation();
  expect(chat).toBeTruthy();
  const rejectLoad = () => writeFile(path.join(profile, "reject-load"), "");
  const sessionCalls = async () => (await calls()).filter(([method]) => method.startsWith("session/"));
  const submit = async (text: string) => {
    await input.fill(text);
    await input.press("Enter");
  };
  const checkpoint = (await sessionCalls()).length;
  await rejectLoad();
  await submit("/compact");
  await expect(reopened.getByText(/官方智能体未能压缩此聊天/).first()).toBeVisible({ timeout: 15_000 });
  expect((await sessionCalls()).slice(checkpoint)).toEqual([["session/load", owner, false]]);
  await expect(restored).toHaveCount(2);
  await submit("/compact");
  await expect(restored).toHaveCount(3, { timeout: 15_000 });
  expect((await sessionCalls()).slice(checkpoint + 1)).toEqual([
    ["session/load", owner, false], ["session/prompt", owner, true],
  ]);

  await submit("两次压缩之间");
  await expect(reopened.locator(".assistant-cell-wrap").filter({ hasText: "本轮独立回复" })).toBeVisible({ timeout: 15_000 });
  await reopened.waitForFunction(() => !(window as any).__zustandStore.getState().isStreaming);
  await rejectLoad();
  await submit("/compact");
  const compactFailures = reopened.getByRole("alert").filter({ hasText: "官方智能体未能压缩此聊天" });
  await expect(compactFailures).toHaveCount(2, { timeout: 15_000 });
  const order = await reopened.evaluate(() => {
    const { messages } = (window as any).__zustandStore.getState();
    return messages.filter((m: any) => m.failureMessage?.includes("官方智能体未能压缩此聊天") || m.content === "本轮独立回复")
      .map((m: any) => m.failureMessage ? "failure" : "answer");
  });
  expect(order).toEqual(["failure", "answer", "failure"]);
  expect((await sessionCalls()).slice(checkpoint + 3)).toEqual([
    ["session/load", owner, false], ["session/prompt", owner, false], ["session/load", owner, false],
  ]);
  const failedRow = reopened.locator(".mc-sidebar-left [data-session-row]").filter({ has: reopened.locator(".mc-session-status-error") });
  const errorIcon = failedRow.locator(".mc-session-status-error");
  const actions = failedRow.locator(".mc-session-action-rail");
  const nav = failedRow.locator("[data-interactive-row-button]");
  await input.focus();
  await input.hover();
  await expect(errorIcon).toBeVisible();
  await expect(actions).toHaveCSS("opacity", "0");
  await expect(errorIcon).toHaveAccessibleName("任务未成功");
  await expect(errorIcon).toHaveCSS("width", "20px");
  await expect(errorIcon.locator('svg[data-source-icon="circle-info-light-16"]')).toHaveCSS("width", "16px");
  const idleWidth = (await nav.boundingBox())!.width;
  await failedRow.screenshot({ path: info.outputPath("failed-row-idle.png") });
  await nav.hover();
  await expect(actions).toHaveCSS("opacity", "1");
  await expect(errorIcon).toBeHidden();
  await expect(actions.getByRole("button")).toHaveCount(2);
  await failedRow.screenshot({ path: info.outputPath("failed-row-hover.png") });
  await input.hover();
  await expect(errorIcon).toBeVisible();
  await nav.press("Tab");
  await expect(actions.getByRole("button").first()).toBeFocused();
  await expect(actions).toHaveCSS("opacity", "1");
  await expect(errorIcon).toBeHidden();
  await input.focus();
  await expect(errorIcon).toBeVisible();
  expect((await nav.boundingBox())!.width).toBe(idleWidth);
  await reopened.screenshot({ path: info.outputPath("native-failures.png") });

  // A rejection after a visible progress item replaces that exact item.
  // Neither an interrupted row nor a raw auth diagnostic should remain.
  const afterStart = (await sessionCalls()).length;
  await writeFile(path.join(profile, "reject-compact"), "");
  await submit("/compact");
  await expect(compactFailures).toHaveCount(3, { timeout: 15_000 });
  await expect(reopened.locator(".context-compaction-cell")).toHaveCount(3);
  await expect(reopened.getByText(/优化已中断|压缩已中断|HTTP 401|private native diagnostic/)).toHaveCount(0);
  await reopened.screenshot({ path: info.outputPath("native-rejected.png") });
  await submit("/compact");
  await expect(restored).toHaveCount(4, { timeout: 15_000 });
  expect((await sessionCalls()).slice(afterStart)).toEqual([
    ["session/load", owner, false], ["session/prompt", owner, true],
    ["session/load", owner, false], ["session/prompt", owner, true],
  ]);
  expect(apiProbe.requests).toEqual([]);

  // Retrying a failed input rewinds the local turn. Its replacement session
  // must receive exactly the retained history, then own subsequent prompts.
  const handoff = (await sessionCalls()).length;
  await rejectLoad();
  await submit("交接重试");
  await expect(reopened.getByRole("alert").filter({ hasText: "ACP_SESSION_LOAD_UNAVAILABLE" })).toBeVisible({ timeout: 15_000 });
  expect((await sessionCalls()).slice(handoff)).toEqual([["session/load", owner, false]]);
  await reopened.waitForFunction(() => !(window as any).__zustandStore.getState().isStreaming);
  await reopened.locator('button[data-error-recovery="retry"]').click();
  await expect(reopened.locator(".assistant-cell-wrap").filter({ hasText: "保留的上下文已交接" })).toBeVisible({ timeout: 15_000 });
  await reopened.waitForFunction(() => !(window as any).__zustandStore.getState().isStreaming);
  const retry = (await sessionCalls()).slice(handoff + 1);
  const replacement = retry[0]?.[1];
  expect(replacement).toBeTruthy();
  expect(replacement).not.toBe(owner);
  expect(retry).toEqual([["session/new", replacement, false], ["session/prompt", replacement, false]]);
  await submit("交接后继续");
  await expect(reopened.locator(".assistant-cell-wrap").filter({ hasText: "已从新会话继续" })).toBeVisible({ timeout: 15_000 });
  expect((await sessionCalls()).slice(handoff + 3)).toEqual([
    ["session/load", replacement, false], ["session/prompt", replacement, false],
  ]);
  expect(await conversation()).toBe(chat);
  expect(apiProbe.requests).toEqual([]);
  await expect(reopened.getByText(/HTTP 401|模型鉴权失败|Unexpected API fallback/)).toHaveCount(0);
  await reopened.screenshot({ path: info.outputPath("native-recovered.png") });
});
