import { expect, type Page } from "@playwright/test";
import { readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import path from "node:path";
import { test } from "./fixtures/desktop-session";

const synthetic = { first: "fixture-key-one", second: "fixture-key-two", draft: "fixture-key-draft" };
const masked = "••••••••";
const settings = "/api/llm/settings";
const refresh = "/api/llm/models/refresh";
const containsKey = (value: string) => Object.values(synthetic).some(key => value.includes(key));

// Electron can release DevTools PUT response bodies early. Observe a clone
// of the actual fetch, without replacing any request, response or consumer.
async function receive(page: Page, method: string, route: string, click: () => Promise<void>) {
  const observer = await page.evaluateHandle(({ method, route }) => {
    const original = window.fetch;
    const state = {
      text: null as Promise<string> | null,
      reset: () => { window.fetch = original; },
    };
    window.fetch = async (...args) => {
      const response = await original(...args);
      if (response.url && (args[1]?.method ?? "GET") === method && new URL(response.url).pathname === route) {
        state.text = response.clone().text();
      }
      return response;
    };
    return state;
  }, { method, route });
  try {
    const [response] = await Promise.all([
      page.waitForResponse(item => item.request().method() === method && new URL(item.url()).pathname === route),
      click(),
    ]);
    expect(response.status()).toBe(200);
    expect(response.headers()["cache-control"]).toBe("no-store");
    await expect.poll(() => observer.evaluate(state => state.text !== null)).toBe(true);
    const text = await observer.evaluate(state => state.text!);
    expect(containsKey(text)).toBe(false);
    return { body: JSON.parse(text), request: response.request() };
  } finally {
    await observer.evaluate(state => state.reset());
    await observer.dispose();
  }
}

async function openProviders(page: Page) {
  page.setDefaultTimeout(12_000);
  page.on("dialog", dialog => { if (dialog.type() !== "beforeunload") void dialog.dismiss(); });
  await page.waitForFunction(() => (window as any).__zustandStore.getState().composerDraftsReady);
  await page.keyboard.press("ControlOrMeta+,");
  await page.locator("#settings-search").fill("模型与账号");
  const result = page.locator(".settings-search-results").getByRole("button", { name: "模型与账号", exact: true });
  const { body } = await receive(page, "GET", settings, () => result.click());
  await expect(page.getByRole("main", { name: "模型与账号" })).toBeVisible();
  return body;
}

test.describe("macOS provider storage", () => {
  test.skip(process.platform !== "darwin", "Requires the desktop fixture's isolated macOS credential stores");
  test("Codex verification uses the desktop runtime and recovers from a failing explicit CLI", async ({ desktop: { page, profile } }, info) => {
    test.setTimeout(60_000);
    await openProviders(page);
    await page.getByRole("button", { name: /^添加官方智能体账号/ }).click();
    await page.getByRole("option", { name: /^Codex\b/ }).click();
    const account = page.getByRole("region", { name: "Codex", exact: true });
    const verify = account.getByRole("button", { name: "验证连接", exact: true });
    const signedOut = /已检测到本机 CLI，但尚未登录/;
    const checkSignedOut = async () => {
      await verify.click();
      await expect(account.getByText(signedOut)).toBeVisible({ timeout: 12_000 });
      await expect(page.getByText(signedOut)).toHaveCount(1);
      await expect(account.getByRole("button", { name: "登录", exact: true })).toBeEnabled();
      await expect(page.getByText(/退出码 126/)).toHaveCount(0);
    };
    const edit = async (binary: string) => {
      await account.getByRole("button", { name: "编辑", exact: true }).click();
      await account.getByLabel("可执行文件路径").fill(binary);
      await account.getByRole("button", { name: "保存", exact: true }).click();
      const dialog = page.getByRole("dialog", { name: /确认修改可执行程序配置/ });
      await dialog.getByRole("button", { name: /确认(并)?保存/ }).click();
      await expect(dialog).toBeHidden();
      await expect(account.getByLabel("可执行文件路径")).toBeHidden();
    };
    await checkSignedOut();
    const shim = path.join(profile, "codex-unavailable");
    await writeFile(shim, "#!/bin/sh\nexit 126\n", { mode: 0o700 });
    await edit(shim);
    await verify.click();
    await expect(account.getByText("启动失败", { exact: true })).toBeVisible({ timeout: 12_000 });
    await expect(page.getByText(/退出码 126/)).toHaveCount(1);
    await expect(page.getByText("登录验证失败")).toHaveCount(0);
    await expect(verify).toBeEnabled();
    await page.screenshot({ path: info.outputPath("codex-startup-failed.png") });
    await edit("");
    await checkSignedOut();
    await page.screenshot({ path: info.outputPath("codex-runtime-restored.png") });
  });

  test("saved provider credentials remain scoped during edits and disappear after an ephemeral restart", async ({ desktop }, info) => {
    test.setTimeout(100_000);
    // Record which synthetic profile authenticated, never the authorization header.
    const calls: Array<{ endpoint: string; owner: string }> = [];
    const server = createServer((request, response) => {
      const auth = request.headers.authorization;
      const owner = auth === undefined ? "none" : Object.entries(synthetic).find(([, key]) => auth === "Bearer " + key)?.[0] ?? "unexpected";
      if (request.url?.endsWith("/models")) calls.push({ endpoint: request.url, owner });
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ object: "list", data: [{ id: "fixture-model", object: "model" }] }));
    });
    await new Promise<void>((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
    try {
      const port = (server.address() as { port: number }).port;
      const url = (id: string) => "http://127.0.0.1:" + port + "/" + id + "/v1";
      const page = desktop.page;
      await openProviders(page);
      const button = (name: string) => page.getByRole("button", { name, exact: true });
      const field = page.getByLabel("API 密钥", { exact: true });
      const address = page.getByLabel("接口地址", { exact: true });
      const name = page.getByLabel("提供商显示名称", { exact: true });
      let writes = 0;
      page.on("request", request => {
        if (request.method() === "PUT" && new URL(request.url()).pathname === settings) writes++;
      });
      const save = async (replacement: boolean) => {
        const { request, body } = await receive(page, "PUT", settings, () => button("保存").click());
        const sent = request.postDataJSON().custom;
        expect(Object.hasOwn(sent, "api_key")).toBe(replacement);
        expect(Object.hasOwn(sent, "headers")).toBe(false);
        const id = body.saved_profile_id;
        expect(body.provider_profiles[id].has_api_key).toBe(true);
        await expect(field).not.toBeVisible();
        return id as string;
      };
      const create = async (id: "first" | "second") => {
        await button("添加提供商").click();
        await name.fill("Fixture " + id);
        await address.fill(url(id));
        await expect(field).toHaveAttribute("type", "password");
        await field.fill(synthetic[id]);
        await button("添加模型").click();
        const model = page.getByPlaceholder("实际请求模型 ID");
        await model.fill("fixture-model");
        await model.blur();
        return save(true);
      };
      const edit = async (id: string) => {
        await button("编辑 Fixture " + id).click();
        await expect(field).toHaveValue("");
        await expect(field).toHaveAttribute("placeholder", masked);
      };
      const discover = async (endpoint: string, owner: string) => {
        const mark = calls.length;
        const { request, body } = await receive(page, "POST", refresh, () => button("获取模型列表").click());
        expect(containsKey(request.postData() ?? "")).toBe(false);
        expect(body.source).toBe("live");
        expect(calls.slice(mark)).toEqual([{ endpoint: "/" + endpoint + "/v1/models", owner }]);
      };
      const discard = async () => {
        await button("取消").click();
        await button("放弃").click();
        await expect(field).not.toBeVisible();
      };
      const first = await create("first");
      const second = await create("second");
      expect(second).not.toBe(first);
      await edit("first");
      await page.locator(".provider-form-pair-auth").screenshot({ path: info.outputPath("provider-key.png") });
      await discover("first", "first");
      await address.fill(url("second"));
      await expect(field).not.toHaveAttribute("placeholder", masked);
      await discover("second", "none");
      await field.fill(synthetic.draft);
      await discard();
      expect(writes).toBe(2);

      await edit("second");
      await discover("second", "second");
      await button("返回提供商列表").click();
      await edit("first");
      await expect(address).toHaveValue(url("first"));
      await name.fill("Fixture renamed");
      expect(await save(false)).toBe(first);
      await edit("renamed");
      await discover("first", "first");

      // Only the failure response is simulated. Verify the original saved
      // profile through real discovery after discarding the failed draft.
      await page.route("**" + settings, route => route.request().method() === "PUT"
        ? route.fulfill({ status: 503, json: { detail: "Fixture store unavailable" } }) : route.continue(), { times: 1 });
      await field.fill(synthetic.draft);
      await button("保存").click();
      await expect(page.getByRole("main", { name: "模型与账号" }).getByRole("alert")).toContainText("Fixture store unavailable");
      await expect(field).toHaveValue(synthetic.draft);
      await discard();
      await edit("renamed");
      await discover("first", "first");
      for (const file of ["settings.json", ".minicode/vault.json"]) {
        expect(containsKey(await readFile(path.join(desktop.profile, file), "utf8"))).toBe(false);
      }

      const alternate = await openProviders(await desktop.restart("alternate"));
      expect(alternate.provider_profiles?.[first]).toBeUndefined();
      expect(alternate.provider_profiles?.[second]).toBeUndefined();
      const restored = await openProviders(await desktop.restart("primary"));
      for (const id of [first, second]) expect(restored.provider_profiles[id].has_api_key).toBe(false);
      await desktop.page.getByRole("button", { name: "编辑 Fixture renamed" }).click();
      const empty = desktop.page.getByLabel("API 密钥", { exact: true });
      await expect(empty).toHaveValue("");
      await expect(empty).not.toHaveAttribute("placeholder", masked);
    } finally {
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });

  test("built-in provider credentials stay on their own wire format and Bedrock never saves a cancelled login", async ({ desktop }, info) => {
    test.setTimeout(90_000);
    const calls: Array<{ endpoint: string; bearer: boolean; anthropic: boolean; version: boolean }> = [];
    const server = createServer((request, response) => {
      if (request.url?.endsWith("/models")) {
        const openai = request.url.startsWith("/openai/");
        calls.push({
          endpoint: request.url,
          bearer: openai ? request.headers.authorization === "Bearer " + synthetic.first : !request.headers.authorization,
          anthropic: openai ? !request.headers["x-api-key"] : request.headers["x-api-key"] === synthetic.second,
          version: Boolean(request.headers["anthropic-version"]),
        });
      }
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ object: "list", data: [{ id: "fixture-model", object: "model" }] }));
    });
    await new Promise<void>((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
    try {
      const port = (server.address() as { port: number }).port;
      const page = desktop.page;
      await openProviders(page);
      const button = (name: string) => page.getByRole("button", { name, exact: true });
      const field = page.getByLabel("API 密钥", { exact: true });
      for (const [provider, label, key] of [["openai", "OpenAI", synthetic.first], ["anthropic", "Anthropic", synthetic.second]] as const) {
        await button("添加提供商").click();
        await field.fill(synthetic.draft);
        await button("提供商类型，当前：自定义").click();
        await page.getByRole("option", { name: label, exact: true }).click();
        await expect(field).toHaveValue("");
        await expect(field).toHaveAttribute("type", "password");
        await page.getByLabel("提供商显示名称", { exact: true }).fill("Fixture " + label);
        await page.getByLabel("接口地址", { exact: true }).fill("http://127.0.0.1:" + port + "/" + provider + "/v1");
        await field.fill(key);
        await button("添加模型").click();
        const model = page.getByPlaceholder("实际请求模型 ID");
        await model.fill("fixture-model");
        await model.blur();
        const { body, request } = await receive(page, "PUT", settings, () => button("保存").click());
        expect(request.postDataJSON()[provider].api_key === key).toBe(true);
        expect((body.provider_profiles?.[body.saved_profile_id] ?? body[provider]).has_api_key).toBe(true);
        await expect(field).not.toBeVisible();
      }
      for (const [provider, label] of [["openai", "OpenAI"], ["anthropic", "Anthropic"]] as const) {
        await button("编辑 Fixture " + label).click();
        await expect(field).toHaveValue("");
        await expect(field).toHaveAttribute("placeholder", masked);
        const mark = calls.length;
        const { body, request } = await receive(page, "POST", refresh, () => button("获取模型列表").click());
        expect(containsKey(request.postData() ?? "")).toBe(false);
        expect(body.source).toBe("live");
        expect(calls.slice(mark)).toEqual([{
          endpoint: "/" + provider + "/v1/models", bearer: true, anthropic: true, version: provider === "anthropic",
        }]);
        await button("返回提供商列表").click();
      }

      // Do not inspect a workstation's AWS settings. Only discovery is
      // substituted. The credential form, submission and storage are real.
      await page.route("**/api/llm/bedrock/discover", route => route.fulfill({
        json: { profiles: [], environmentCredentials: [] },
      }));
      const setup = "/api/llm/bedrock/setup";
      let submissions = 0;
      page.on("request", request => {
        if (request.method() === "POST" && new URL(request.url()).pathname === setup) submissions++;
      });
      await button("添加提供商").click();
      await field.fill(synthetic.draft);
      await button("使用 Amazon Bedrock").click();
      const form = page.getByRole("region", { name: "设置 Amazon Bedrock" });
      const choose = (name: string) => form.getByRole("button", { name, exact: true }).click();
      await choose("AWS 访问密钥");
      for (const label of ["AWS 秘密访问密钥", "AWS 会话 Token（非必填）"]) {
        await expect(form.getByLabel(label)).toHaveAttribute("type", "password");
        await form.getByLabel(label).fill(synthetic.second);
      }
      await choose("选择其他登录方式");
      await choose("返回");
      await expect(field).toHaveValue(synthetic.draft);
      expect(submissions).toBe(0);
      await button("使用 Amazon Bedrock").click();
      await choose("Bedrock API 密钥");
      const apiKey = form.getByLabel("Bedrock API 密钥");
      await expect(apiKey).toHaveAttribute("type", "password");
      await expect(apiKey).toHaveValue("");
      await apiKey.fill(synthetic.first);
      await form.getByLabel("AWS 区域").fill("us-west-2");
      await form.screenshot({ path: info.outputPath("bedrock-key.png") });
      const { request, body } = await receive(page, "POST", setup, () => choose("继续"));
      const sent = request.postDataJSON();
      expect(sent.type).toBe("amazonBedrock");
      expect(sent.apiKey === synthetic.first).toBe(true);
      expect(sent.confirm_sensitive_change).toBe(true);
      expect(sent.secretAccessKey).toBeUndefined();
      expect(sent.sessionToken).toBeUndefined();
      const saved = body.provider_profiles[body.saved_profile_id];
      expect(saved.aws).toEqual({ endpoint: "mantle", region: "us-west-2" });
      expect(saved.api_key).toBe("");
      expect(JSON.stringify(body)).not.toContain("credential_id");
      expect(submissions).toBe(1);
      await expect(form).not.toBeVisible();
      await button("编辑 Amazon Bedrock").click();
      await expect(field).not.toBeVisible();
      await expect(button("提供商类型，当前：Amazon Bedrock")).toBeVisible();
      const reference = async () => {
        const profile = JSON.parse(await readFile(path.join(desktop.profile, "settings.json"), "utf8"));
        return profile.llm.provider_profiles[body.saved_profile_id].aws.credential_id;
      };
      const original = await reference();
      expect(Boolean(original)).toBe(true);
      await page.getByLabel("提供商显示名称", { exact: true }).fill("Fixture Bedrock");
      const edited = await receive(page, "PUT", settings, () => button("保存").click());
      expect(edited.request.postDataJSON().custom).not.toHaveProperty("aws");
      expect(JSON.stringify(edited.body)).not.toContain("credential_id");
      expect(edited.body.provider_profiles[body.saved_profile_id].aws).toEqual(saved.aws);
      expect((await reference()) === original).toBe(true);
      await expect(button("编辑 Fixture Bedrock")).toBeVisible();
      expect(submissions).toBe(1);
      for (const file of ["settings.json", ".minicode/vault.json"]) {
        expect(containsKey(await readFile(path.join(desktop.profile, file), "utf8"))).toBe(false);
      }
    } finally {
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });
});
