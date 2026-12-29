import { expect } from "@playwright/test";
import { mkdir, readFile, readdir } from "node:fs/promises";
import { createServer } from "node:http";
import path from "node:path";
import { test } from "./fixtures/desktop-session";

for (const source of ["attachment", "post", "blob", "data"]) {
  test(`automatic downloads wait for the page decision before publishing the second file (${source})`, async ({ desktop }, info) => {
    test.setTimeout(100_000);
    const { app, page, profile } = desktop;
    const folder = path.join(profile, "test-downloads");
    await mkdir(folder);
    await app.evaluate(({ app }, folder) => app.setPath("downloads", folder), folder);
    const temporary = await app.evaluate(({ app }) => app.getPath("temp"));
    const staged = async () => (await readdir(temporary)).filter(name => name.startsWith(".mc-pending-download-")).sort();
    const baseline = await staged();
    let documentId = 0;
    const hits: string[] = [];
    const server = createServer((request, response) => {
      const name = request.url?.match(/^\/([a-z]+-[12]\.txt)$/)?.[1];
      if (name) {
        hits.push(request.method + " " + name);
        response.writeHead(200, { "content-type": "text/plain", "content-disposition": "attachment; filename=" + name,
          "cache-control": "no-store" });
        response.end("Download fixture " + name);
        return;
      }
      if (request.url !== "/") { response.writeHead(404); response.end(); return; }
      response.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
      response.end(`<!doctype html><title>Download fixture</title><body data-document="${++documentId}"><button>dismiss</button><button>leave</button><button>allow</button>
        <button>repeat</button><button>block</button><script>
          for (const button of document.querySelectorAll("button")) button.onclick = () => {
            function download(index) {
              const link = document.createElement("a");
              link.download = button.textContent + "-" + index + ".txt";
              const text = "Download fixture " + link.download;
              const source = ${JSON.stringify(source)};
              if (source === "post" && index === 2) {
                const form = document.createElement("form");
                form.method = "POST";
                form.action = "/" + link.download;
                document.body.append(form);
                form.submit();
                return;
              }
              link.href = source === "blob" ? URL.createObjectURL(new Blob([text], { type: "text/plain" }))
                : source === "data" ? "data:text/plain," + encodeURIComponent(text) : "/" + link.download;
              link.click();
            }
            download(1);
            setTimeout(() => download(2), 180);
          };
        </script>`);
    });
    try {
      await new Promise<void>((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
      const origin = "http://127.0.0.1:" + (server.address() as { port: number }).port;
      await page.evaluate(() => (window as any).__zustandStore.getState().createConversation({ bindWorkspace: false, appMode: "cowork" }));
      await page.waitForFunction(() => (window as any).__zustandStore.getState().conversationId);
      await page.keyboard.press("ControlOrMeta+t");
      const address = page.getByRole("textbox", { name: "搜索或输入网址", exact: true });
      await address.fill(origin + "/");
      await address.press("Enter");
      await expect(page.getByRole("tab", { name: /Download fixture/ })).toBeVisible();
      const guest = app.context().pages().find(candidate => candidate.url() === origin + "/")!;
      const prompt = page.getByTestId("browser-permission-prompt");
      const sites = () => page.evaluate(async () => (await (window as any).__MINICODE_RUNTIME__.desktop.embeddedBrowser.getSitePolicy()).sites);
      const downloads = () => page.evaluate(async () => (await (window as any).__MINICODE_RUNTIME__.desktop.embeddedBrowser.downloads())
        .map((record: { filename: string }) => record.filename).sort());
      const completed: string[] = [];
      const saved = async (name: string) => {
        await expect.poll(() => readFile(path.join(folder, name), "utf8").catch(() => null)).toBe("Download fixture " + name);
        completed.push(name);
      };
      const peek = page.locator("[data-browser-download-peek]");
      const dismissPeek = async (filename: string) => {
        await expect(peek).toContainText(filename);
        await peek.getByRole("button", { name: "关闭", exact: true }).click();
        await expect(peek).toBeHidden();
      };
      for (const choice of ["dismiss", "leave", "allow", "repeat", "block"]) {
        if (choice === "block") await guest.reload();
        const previous = await guest.locator("body").getAttribute("data-document");
        await guest.getByRole("button", { name: choice, exact: true }).click();
        await saved(choice + "-1.txt");
        const second = choice + "-2.txt";
        if (choice !== "repeat") {
          await dismissPeek(choice + "-1.txt");
          await expect(prompt, choice).toContainText(origin + " 想要", { timeout: 10_000 });
          await expect(prompt.getByRole("listitem")).toHaveText(["下载多个文件"]);
          await expect.poll(downloads).toEqual(completed.sort());
          expect(await readdir(folder)).not.toContain(second);
          if (choice === "leave") {
            // The pending POST terminates with ERR_ABORTED. Verify the
            // replacement document itself, independently of the old request.
            await app.evaluate(({ webContents }, url) => {
              webContents.getAllWebContents().find(contents => contents.getURL() === url)!.reload();
            }, origin + "/");
            await expect(guest.locator("body")).toHaveAttribute("data-document", String(Number(previous) + 1));
          } else if (choice === "dismiss") {
            if (source === "attachment") await page.screenshot({ path: info.outputPath("download-prompt.png") });
            await prompt.getByRole("button", { name: "关闭权限请求" }).click();
          } else {
            await prompt.getByTestId(choice === "allow" ? "browser-permission-allow-once" : "browser-permission-block").click();
          }
        }
        await expect(prompt).toBeHidden();
        if (choice === "allow" || choice === "repeat") {
          await saved(second);
          await dismissPeek(second);
        }
        const expected = source === "attachment" ? ["GET " + second] : source === "post" ? ["POST " + second] : [];
        expect(hits.filter(hit => hit.endsWith(" " + second))).toEqual(expected);
        await expect.poll(staged).toEqual(baseline);
        await expect(guest).toHaveURL(origin + "/");
        await expect(guest.getByRole("button", { name: choice, exact: true })).toBeVisible();
        expect(await sites()).toEqual(choice === "block" ? [{ origin, settings: { automaticDownloads: "block" } }] : []);
        await expect.poll(downloads).toEqual(completed.sort());
        await expect.poll(async () => (await readdir(folder)).sort()).toEqual(completed.sort());
      }
    } finally {
      server.closeAllConnections();
      if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });
}
