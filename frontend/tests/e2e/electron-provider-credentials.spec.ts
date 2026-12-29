import { expect, type Page } from "@playwright/test";
import { readFile } from "node:fs/promises";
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
});
