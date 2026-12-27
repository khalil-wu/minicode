/* @vitest-environment jsdom */
import fs from "node:fs";
import path from "node:path";
import { gunzipSync } from "node:zlib";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { LanguageProvider, formatSourceRichMessage, translate, useI18n } from "./index";
import { findLocaleCatalog } from "./locale";
import { loadLocaleMessages } from "./locale-loader";
import defaults from "./source-message-defaults.json";

const directory = path.resolve(__dirname, "../../public/locales");
const detail = "用户原文 <script>literal</script> — Arabic العربية";
beforeAll(() => vi.stubGlobal("fetch", async (url: string | URL | Request) => {
  const bytes = fs.readFileSync(path.join(directory, String(url).split("/").at(-1)!));
  return new Response(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer);
}));
afterEach(cleanup);
afterAll(() => vi.unstubAllGlobals());

function RichFixture({ status = "completed" }: { status?: string }) {
  const { formatRichMessage } = useI18n();
  return <>
    <p data-testid="web">{formatRichMessage({ id: "codex.webSearch.summary.withDetail" }, {
      status, detail,
      label: chunks => <span data-testid="label">{chunks}</span>,
      detailText: chunks => <span data-testid="detail">{chunks}</span>,
    })}</p>
    <p data-testid="permissions">{formatRichMessage({ id: "settings.agent.permissionsMode.fullAccess.description" }, {
      a: chunks => <a href="https://example.test/permissions">{chunks}</a>,
    })}</p>
  </>;
}

it("uses the original web-search select ICU and returns structured text with literal user detail", () => {
  const view = render(<LanguageProvider locale="en-US"><RichFixture /></LanguageProvider>);
  expect(screen.getByTestId("label").textContent).toBe("Searched the web");
  expect(screen.getByTestId("detail").textContent).toBe("for " + detail);
  expect(screen.getByTestId("web").textContent).toBe("Searched the web for " + detail);
  expect(screen.getByTestId("web").querySelector("script")).toBeNull();
  view.rerender(<LanguageProvider locale="en-US"><RichFixture status="in_progress" /></LanguageProvider>);
  expect(screen.getByTestId("label").textContent).toBe("Searching the web");
  expect(formatSourceRichMessage("en-US", { id: "codex.webSearch.summary.withoutDetail" }, { status: "completed" })).toBe("Searched the web");
  expect(formatSourceRichMessage("en-US", { id: "codex.webSearch.summary.withoutDetail" }, { status: "in_progress" })).toBe("Searching the web");
});

it.each(["fr-FR", "ar", "ja-JP"])("renders %s source tags as real elements while retaining user detail", async locale => {
  const entry = findLocaleCatalog(locale)!;
  const keys: string[] = JSON.parse(gunzipSync(fs.readFileSync(path.join(directory, entry.keys))).toString());
  const values: string[] = JSON.parse(gunzipSync(fs.readFileSync(path.join(directory, entry.values))).toString());
  const source = Object.fromEntries(keys.map((key, index) => [key, values[index]]));
  const view = render(<LanguageProvider locale="en-US"><RichFixture /></LanguageProvider>);
  view.rerender(<LanguageProvider locale={locale}><RichFixture /></LanguageProvider>);
  await act(async () => { await loadLocaleMessages(entry); });
  const expectedLink = source["settings.agent.permissionsMode.fullAccess.description"].match(/<a>(.*?)<\/a>/)![1];
  await waitFor(() => expect(screen.getByRole("link").textContent).toBe(expectedLink));
  expect(screen.getByTestId("web").textContent).toContain(detail);
  expect(screen.getByTestId("label").textContent).toBeTruthy();
  expect(screen.getByTestId("web").querySelector("script")).toBeNull();
  expect(screen.getByTestId("permissions").textContent).not.toContain("<a>");
  expect(document.documentElement.lang).toBe(locale);
});

it("keeps the exact original default descriptors for web-search and the permission link", () => {
  expect(defaults["codex.webSearch.summary.withDetail"]).toBe('{status, select, completed {<label>Searched the web</label> <detailText>for {detail}</detailText>} other {<label>Searching the web</label> <detailText>for {detail}</detailText>}}');
  expect(defaults["codex.webSearch.summary.withoutDetail"]).toBe("{status, select, completed {Searched the web} other {Searching the web}}");
  expect(defaults["settings.agent.permissionsMode.fullAccess.description"]).toContain("<a>Learn more</a>");
});

it("formats ICU plurals and Batch 5 aligned copy in translate() without a fetched catalog", () => {
  expect(translate("en-US", "{count} 个插件", { count: 0 })).toBe("0 plugins");
  expect(translate("en-US", "{count} 个插件", { count: 1 })).toBe("1 plugin");
  expect(translate("en-US", "{count} 个插件", { count: 2 })).toBe("2 plugins");
  expect(translate("zh-CN", "{count} 个插件", { count: 1 })).toBe("1 个插件");
  expect(translate("zh-CN", "{count} 个插件", { count: 3 })).toBe("3 个插件");
  expect(translate("en-US", "未找到匹配的归档聊天")).toBe("No matching archived chats");
  expect(translate("zh-CN", "未找到匹配的归档聊天")).toBe("未找到匹配的归档聊天");
  expect(translate("en-US", "播放音效")).toBe("Play sound effect");
  expect(translate("en-US", "播放应用快照音效")).toBe("Play appshot sound effect");
  expect(translate("en-US", "截取窗口时播放提示音")).toBe("Play a sound when a window is captured");
  expect(translate("zh-CN", "截取窗口时播放提示音")).toBe("截取窗口时播放提示音");
  expect(translate("en-US", "应如何批准操作？")).toBe("How should MiniCode actions be approved?");
  expect(translate("zh-CN", "应如何批准操作？")).toBe("应如何批准 MiniCode 操作？");
  expect(translate("zh-CN", "创建一个项目")).toBe("创建项目");
  expect(translate("zh-CN", "向 MiniCode 添加本地项目")).toBe("将本地项目添加到 MiniCode");
  expect(translate("en-US", "在其他应用中使用语音输入")).toBe("Dictate in other apps");
});
