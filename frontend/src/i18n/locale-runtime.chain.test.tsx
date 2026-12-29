/* @vitest-environment jsdom */
import fs from "node:fs";
import path from "node:path";
import { gunzipSync } from "node:zlib";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { AgentProcessSummary } from "../agent-loop/components/AgentProcessSummary";
import { PersistentTurnProgress } from "../composer/PersistentTurn";
import { AppLanguageBridge, LanguageProvider, formatSourceMessage, useI18n } from "./index";
import { findLocaleCatalog, getLanguageChoices, getLocaleCatalogs, languageMatches, localeDirection, localesEqual, normalizeLocale, resolveLocale, resolveLocaleSelection } from "./locale";
import { getCachedLocaleMessages, loadLocaleMessages } from "./locale-loader";

const directory = path.resolve(__dirname, "../../public/locales");
const requests: string[] = [];
const failFiles = new Set<string>();
function originalCatalog(locale: string) {
  const entry = findLocaleCatalog(locale)!;
  const keys: string[] = JSON.parse(gunzipSync(fs.readFileSync(path.join(directory, entry.keys))).toString());
  const values: string[] = JSON.parse(gunzipSync(fs.readFileSync(path.join(directory, entry.values))).toString());
  return Object.fromEntries(keys.map((key, index) => [key, values[index]]));
}
beforeAll(() => {
  vi.stubGlobal("fetch", async (url: string | URL | Request) => {
    const file = String(url).split("/").at(-1)!;
    requests.push(file);
    if (failFiles.delete(file)) return new Response("failed", { status: 503 });
    const bytes = fs.readFileSync(path.join(directory, file));
    return new Response(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer);
  });
});
afterEach(cleanup);
afterAll(() => vi.unstubAllGlobals());

function LocaleFixture() {
  const { t, formatMessage } = useI18n();
  return <>
    <p data-testid="native-title">{formatMessage({ id: "settings.ide.language.label" })}</p>
    <p data-testid="native-general">{t("常规")}</p>
    <p data-testid="native-pointer">{t("使用指针光标")}</p>
    <textarea data-testid="draft" defaultValue="用户原文 $skill @文件 — unsent draft" />
  </>;
}

it("shares each pending load, caches success and retries an actual failed catalog fetch", async () => {
  const entry = findLocaleCatalog("am")!;
  failFiles.add(entry.values);
  const first = loadLocaleMessages(entry);
  expect(loadLocaleMessages(entry)).toBe(first);
  await expect(first).rejects.toThrow("Could not load locale catalog: 503");
  expect(getCachedLocaleMessages("am")).toBeUndefined();
  expect(requests).toEqual([entry.keys, entry.values]);
  const loaded = await loadLocaleMessages(entry);
  expect(loaded).toEqual(originalCatalog("am"));
  const count = requests.length;
  expect(await loadLocaleMessages(entry)).toBe(loaded);
  expect(requests).toHaveLength(count);
});

describe("actual Source locale resources and mounted consumers", () => {
  it.each(getLocaleCatalogs().map(entry => [entry.locale] as const))("loads %s and renders its original catalog text without replacing the draft", async locale => {
    const expected = originalCatalog(locale);
    const view = render(<LanguageProvider locale="en-US"><LocaleFixture /></LanguageProvider>);
    const draft = screen.getByTestId("draft");
    fireEvent.change(draft, { target: { value: "仍未发送 — user content is preserved" } });
    view.rerender(<LanguageProvider locale={locale}><LocaleFixture /></LanguageProvider>);
    await waitFor(() => expect(getCachedLocaleMessages(locale)).toBeDefined());
    await waitFor(() => expect(screen.getByTestId("native-title").textContent).toBe(expected["settings.ide.language.label"]));
    expect(screen.getByTestId("native-general").textContent).toBe(expected["settings.nav.general-settings"]);
    expect(screen.getByTestId("native-pointer").textContent).toBe(expected["settings.general.appearance.usePointerCursors.label"]);
    expect(screen.getByTestId("draft")).toBe(draft);
    expect(draft).toHaveProperty("value", "仍未发送 — user content is preserved");
    expect(document.documentElement.lang).toBe(locale);
    expect(document.documentElement.dir).toBe(localeDirection(locale));
    const loaded = getCachedLocaleMessages(locale)!;
    expect(Object.keys(loaded)).toHaveLength(locale === "hi-Latn" ? 36509 : 49254);
    const { "settings.consumerBilling.cancelPlanButton": _patched, ...rest } = loaded;
    const { "settings.consumerBilling.cancelPlanButton": _original, ...expectedRest } = expected;
    expect(rest).toEqual(expectedRest);
    if (locale === "de-DE") expect(loaded["settings.consumerBilling.cancelPlanButton"]).toBe("Verträge hier kündigen");
  });
});

it("switches live work and persistent timers to the original Hungarian duration format", async () => {
  vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
  try {
    const now = 100_000_000;
    vi.setSystemTime(now);
    const progress = (locale: string, startedAt?: number) => <LanguageProvider locale={locale}>
      <AgentProcessSummary status="running" processExpanded={false} hasTimelineItems={false}
        startedAt={startedAt} durationMs={47_000} onToggle={() => undefined} />
      <PersistentTurnProgress turn={{ isSleeping: false, startedAtMs: now - 90_061_000 }} />
      <PersistentTurnProgress turn={{ isSleeping: true, startedAtMs: now, durationMs: 47_000 }} />
    </LanguageProvider>;
    const view = render(progress("en-US", now - 47_000));
    const summary = screen.getByRole("status", { name: "Working for 47s" });
    const [working, sleeping] = screen.getAllByRole("timer");
    expect(working.textContent).toBe("Working 1d 1h 1m 1s");
    expect(sleeping.textContent).toBe("Sleeping 47s");

    view.rerender(progress("hu-HU", now - 47_000));
    await act(async () => { await loadLocaleMessages(findLocaleCatalog("hu-HU")!); });
    expect(screen.getByRole("status", { name: "47mp óta dolgozik" })).toBe(summary);
    expect(working.textContent).toBe("Dolgozom (1nap 1ó 1p 1mp)");
    expect(sleeping.textContent).toBe("Alvó állapot – még 47mp");
    act(() => vi.advanceTimersByTime(1_000));
    expect(screen.getByRole("status", { name: "48mp óta dolgozik" })).toBe(summary);
    expect(working.textContent).toBe("Dolgozom (1nap 1ó 1p 2mp)");
    expect(sleeping.textContent).toBe("Alvó állapot – még 46mp");
    view.rerender(progress("hu-HU"));
    expect(screen.getByRole("status", { name: "Folyamatban" })).toBe(summary);
    act(() => vi.advanceTimersByTime(46_000));
    expect(sleeping.textContent).toBe("Alvó állapot – még 0mp");
  } finally {
    cleanup();
    vi.useRealTimers();
  }
});

it("resolves desktop sidebar headings from the catalog with matching Chinese and English fallbacks", async () => {
  const fr = await loadLocaleMessages(findLocaleCatalog("fr-FR")!);
  for (const [id, english, chinese, french] of [
    ["sidebarElectron.projectsNavLink", "Projects", "项目", "Projets"],
    ["sidebarCustomization.moreDestinations", "More", "更多", "Plus"],
    ["sidebarElectron.inboxRouteNavLink", "Scheduled", "定时任务", "Planifié"],
    ["sidebarElectron.automationsMarkAllRead", "Mark all as read", "全部标记为已读", "Tout marquer comme lu"],
    ["sidebarElectron.skillsAppsRouteNavLink", "Plugins", "插件", "Plugins"],
    ["sidebarElectron.connectionsNavLink", "Connections", "连接", "Connexions"],
    ["sidebarElectron.chatGptWork.recents", "Recents", "最近", "Récents"],
    ["sidebarElectron.pinnedThreads", "Pinned", "置顶", "Épinglés"],
    ["sidebarElectron.pinnedThreads.optionsLabel", "Pinned options", "置顶选项", "Options épinglées"],
    ["sidebarElectron.pinnedThreads.newChat", "New chat in Pinned", "New chat in Pinned", "New chat in Pinned"],
  ]) {
    expect(formatSourceMessage("en-US", { id }, undefined, {})).toBe(english);
    expect(formatSourceMessage("zh-CN", { id }, undefined, {})).toBe(chinese);
    expect(formatSourceMessage("fr-FR", { id }, undefined, fr)).toBe(french);
  }
});

it("retains newer Chinese messages after loading an older catalog and honors catalog overrides", async () => {
  const loaded = await loadLocaleMessages(findLocaleCatalog("zh-CN")!);
  const reset = { id: "codex.remoteHostColorPicker.reset" };
  expect(formatSourceMessage("zh-CN", reset, undefined, loaded)).toBe("将连接颜色重置为默认颜色");
  expect(formatSourceMessage("zh-CN", reset, undefined, { [reset.id]: "重置颜色" })).toBe("重置颜色");
  expect(formatSourceMessage("en-US", reset, undefined, {})).toBe("Reset to default connection color");
  expect(formatSourceMessage("fr-FR", reset, undefined, {})).toBe("Reset to default connection color");
  expect(loaded).toEqual(originalCatalog("zh-CN"));
});

it("keeps unverified agent connections distinct from billing tax ID verification failures across real locale catalogs", async () => {
  const loadedZh = await loadLocaleMessages(findLocaleCatalog("zh-CN")!);
  const loadedFr = await loadLocaleMessages(findLocaleCatalog("fr-FR")!);
  function StatusFixture() {
    const { t, formatMessage } = useI18n();
    return <>
      <span data-testid="agent-unverified">{t("尚未验证")}</span>
      <span data-testid="agent-error">{t("登录验证失败")}</span>
      <span data-testid="agent-signed-out">{t("未登录")}</span>
      <span data-testid="agent-disabled">{t("已停用")}</span>
      <span data-testid="billing-tax-unverified">{formatMessage({ id: "settings.consumerBilling.taxIdVerification.unverified" })}</span>
      <span data-testid="security-session-signed-out">{formatMessage({ id: "settings.chatGpt.security.sessions.signedOut" })}</span>
    </>;
  }
  const view = render(<LanguageProvider locale="zh-CN"><StatusFixture /></LanguageProvider>);
  await waitFor(() => expect(getCachedLocaleMessages("zh-CN")).toBe(loadedZh));
  expect(screen.getByTestId("agent-unverified").textContent).toBe("尚未验证");
  expect(screen.getByTestId("billing-tax-unverified").textContent).toBe("验证未通过");
  expect(screen.getByTestId("agent-signed-out").textContent).toBe("未登录");
  expect(screen.getByTestId("security-session-signed-out").textContent).toBe("已退出登录");
  expect(screen.getByTestId("agent-error").textContent).toBe("登录验证失败");
  expect(screen.getByTestId("agent-disabled").textContent).toBe("已停用");
  expect(new Set([
    screen.getByTestId("agent-unverified").textContent,
    screen.getByTestId("agent-error").textContent,
    screen.getByTestId("agent-signed-out").textContent,
    screen.getByTestId("agent-disabled").textContent,
  ]).size).toBe(4);
  view.rerender(<LanguageProvider locale="en-US"><StatusFixture /></LanguageProvider>);
  await waitFor(() => expect(screen.getByTestId("agent-unverified").textContent).toBe("Not verified"));
  expect(screen.getByTestId("billing-tax-unverified").textContent).toBe("Not verified");
  expect(screen.getByTestId("agent-signed-out").textContent).toBe("Signed out");
  expect(screen.getByTestId("security-session-signed-out").textContent).toBe("Signed out");
  expect(formatSourceMessage("fr-FR", { id: "settings.consumerBilling.taxIdVerification.unverified" }, undefined, loadedFr)).toBe("Non vérifié");
  expect(formatSourceMessage("fr-FR", { id: "settings.chatGpt.security.sessions.signedOut" }, undefined, loadedFr)).toBe("Déconnecté");
});

it("uses all 66 actual native names and searches native, English and current UI labels without accents", () => {
  const choices = getLanguageChoices("zh-CN");
  expect(choices).toHaveLength(66);
  expect(new Set(choices.map(choice => choice.locale)).size).toBe(66);
  expect(choices.find(choice => choice.locale === "zh-CN")?.label).toBe("简体中文");
  expect(choices.find(choice => choice.locale === "zh-HK")?.label).toBe("繁體中文（香港）");
  expect(choices.find(choice => choice.locale === "ms-MY")?.label).toBe("Bahasa Melayu");
  const french = choices.find(choice => choice.locale === "fr-FR")!;
  for (const query of ["français", "FRANCAIS", "French", "法语"]) expect(languageMatches(french, query)).toBe(true);
  expect(choices.map(choice => choice.label)).toEqual(choices.map(choice => choice.label).sort((a, b) => a.localeCompare(b)));
});

it("uses the Source English equality, exact match, region and script fallbacks", () => {
  expect(normalizeLocale("  zh_Hant_HK ")).toBe("zh-hant-hk");
  expect(localesEqual("en-US", "EN_gb")).toBe(true);
  expect(localesEqual("fr-CA", "fr-FR")).toBe(false);
  for (const [input, expected] of [["es-MX", "es-419"], ["fr", "fr-FR"], ["pt", "pt-BR"], ["zh-Hant-HK", "zh-HK"], ["zh-Hant", "zh-TW"], ["zh-SG", "zh-CN"], ["ja", "ja-JP"], ["hi-Latn", "hi-Latn"]]) {
    expect(resolveLocale(null, input)).toBe(expected);
  }
  expect(resolveLocale("en-GB", "zh-CN")).toBe("en-GB");
  expect(resolveLocale("ar", "en-US")).toBe("ar");
  expect(localeDirection("ar")).toBe("rtl");
  expect(localeDirection("fa")).toBe("rtl");
  expect(localeDirection("fr-FR")).toBe("ltr");
});

it("formats original ICU messages with the actual formatter and updates separate roots after a catalog load", async () => {
  const descriptor = { id: "codex.review.pullRequests.commentCount", defaultMessage: "{count, plural, one {# comment} other {# comments}}" };
  expect(formatSourceMessage("en-US", descriptor, { count: 1 })).toBe("1 comment");
  expect(formatSourceMessage("en-US", descriptor, { count: 2 })).toBe("2 comments");
  const expected = originalCatalog("fr-FR");
  const view = render(<LanguageProvider locale="en-US"><LocaleFixture /></LanguageProvider>);
  const separate = render(<AppLanguageBridge><LocaleFixture /></AppLanguageBridge>);
  const drafts = screen.getAllByTestId("draft");
  view.rerender(<LanguageProvider locale="fr-FR"><LocaleFixture /></LanguageProvider>);
  await act(async () => { await loadLocaleMessages(findLocaleCatalog("fr-FR")!); });
  await waitFor(() => expect(screen.getAllByTestId("native-title").map(node => node.textContent)).toEqual([expected["settings.ide.language.label"], expected["settings.ide.language.label"]]));
  expect(screen.getAllByTestId("draft")).toEqual(drafts);
  separate.unmount();
});


it("retains the native tl resource entry when the rendered locale canonicalizes to fil", async () => {
  const selection = resolveLocaleSelection("tl", "en-US");
  expect(selection.locale).toBe("fil");
  expect(selection.catalogEntry?.locale).toBe("tl");
  const expected = originalCatalog("tl");
  const view = render(<LanguageProvider locale="en-US"><LocaleFixture /></LanguageProvider>);
  const draft = screen.getByTestId("draft");
  view.rerender(<LanguageProvider locale={selection.locale} catalogEntry={selection.catalogEntry}><LocaleFixture /></LanguageProvider>);
  await waitFor(() => expect(screen.getByTestId("native-title").textContent).toBe(expected["settings.ide.language.label"]));
  expect(screen.getByTestId("native-general").textContent).toBe(expected["settings.nav.general-settings"]);
  expect(screen.getByTestId("native-pointer").textContent).toBe(expected["settings.general.appearance.usePointerCursors.label"]);
  expect(document.documentElement.lang).toBe("fil");
  expect(getCachedLocaleMessages("fil")).toBe(getCachedLocaleMessages("tl"));
  expect(screen.getByTestId("draft")).toBe(draft);
});
