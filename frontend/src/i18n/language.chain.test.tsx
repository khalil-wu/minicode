/* @vitest-environment jsdom */
import fs from "node:fs";
import path from "node:path";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DesktopPreferences } from "../desktop/runtime";

const bridge = vi.hoisted(() => ({
  preferences: { localeOverride: "zh-CN", systemLocale: "en-US" } as unknown as DesktopPreferences,
  changed: null as ((preferences: DesktopPreferences) => void) | null,
}));
vi.mock("../desktop/runtime", () => {
  const api = { preferences: {
    get: () => Promise.resolve(bridge.preferences),
    onChanged: (callback: (preferences: DesktopPreferences) => void) => {
      bridge.changed = callback;
      return () => { bridge.changed = null; };
    },
    set: vi.fn(),
  } };
  return { isDesktop: () => true, desktop: () => api };
});
vi.mock("../overlays/ToastContainer", () => ({ pushToast: vi.fn() }));

import { DesktopLanguageProvider, findCatalogKeyCollisions, I18N_CATALOG_MODULES, LanguageProvider, resolveLocale, translate, useI18n, withLocaleHeader, type Locale, type TranslationKey } from "./index";
import { normalizeAgentErrorMessage } from "../chat/error-messages";
import { readableRecordLabel, recordOutcomeMeta } from "../chat/cells/activity-cell-helpers";
import { showPrompt } from "../overlays/DialogService";
import en from "./en.json";
import zh from "./zh-CN.json";
import desktopEn from "./desktop.en.json";
import desktopZh from "./desktop.zh-CN.json";
import processEn from "./process.en.json";
import processZh from "./process.zh-CN.json";
import rootEn from "./root.en.json";
import rootZh from "./root.zh-CN.json";
import appearanceEn from "./appearance.en.json";
import appearanceZh from "./appearance.zh-CN.json";

function ComposerFixture() {
  const { t } = useI18n();
  return <>
    <button>{t("设置")}</button>
    <textarea aria-label={t("消息输入")} defaultValue="" />
    <p data-testid="user">设置 — 用户原文</p>
    <p data-testid="model">模型正文包含：自动检测</p>
    <pre data-testid="log">C:\项目\设置.ts — 原始工具诊断</pre>
    <span data-testid="attachment">设计稿.png</span>
  </>;
}

afterEach(() => { cleanup(); vi.restoreAllMocks(); });

describe("UI language boundary", () => {
  it("uses the explicit desktop setting, then updates live without replacing the draft or content", async () => {
    bridge.preferences = { localeOverride: "zh-CN", systemLocale: "en-US" } as DesktopPreferences;
    render(<DesktopLanguageProvider><ComposerFixture /></DesktopLanguageProvider>);
    const draft = await screen.findByRole("textbox", { name: "消息输入" });
    fireEvent.change(draft, { target: { value: "未保存的草稿 $skill @文件" } });
    const attachment = screen.getByTestId("attachment");
    act(() => bridge.changed!({ ...bridge.preferences, localeOverride: "en-US" }));
    expect(screen.getByRole("button", { name: "Settings" })).toBeTruthy();
    expect(screen.getByRole("textbox", { name: "Message input" })).toBe(draft);
    expect((draft as HTMLTextAreaElement).value).toBe("未保存的草稿 $skill @文件");
    expect(screen.getByTestId("attachment")).toBe(attachment);
    expect(screen.getByTestId("user").textContent).toBe("设置 — 用户原文");
    expect(screen.getByTestId("model").textContent).toBe("模型正文包含：自动检测");
    expect(screen.getByTestId("log").textContent).toBe(String.raw`C:\项目\设置.ts — 原始工具诊断`);
    expect(document.documentElement.lang).toBe("en-US");
    act(() => bridge.changed!({ ...bridge.preferences, localeOverride: null, systemLocale: "zh-CN" }));
    expect(screen.getByRole("button", { name: "设置" })).toBeTruthy();
    expect(screen.getByRole("textbox", { name: "消息输入" })).toBe(draft);
    expect(document.documentElement.lang).toBe("zh-CN");
  });

  it("keeps the same mounted controls when the locale provider changes", () => {
    const view = render(<LanguageProvider locale="zh-CN"><ComposerFixture /></LanguageProvider>);
    const draft = screen.getByRole("textbox", { name: "消息输入" });
    view.rerender(<LanguageProvider locale="en-US"><ComposerFixture /></LanguageProvider>);
    expect(screen.getByRole("textbox", { name: "Message input" })).toBe(draft);
  });

  it("updates an imperative dialog's own React root without changing its raw text or draft", async () => {
    const view = render(<LanguageProvider locale="en-US"><ComposerFixture /></LanguageProvider>);
    let answer!: Promise<string | null>;
    await act(async () => { answer = showPrompt({ message: "用户原文：设置", defaultValue: "原名称" }); });
    const dialog = screen.getByRole("dialog", { name: "Input required" });
    const input = dialog.querySelector("input")!;
    fireEvent.change(input, { target: { value: "改过且未提交的名称" } });
    expect(screen.getByRole("button", { name: "OK" })).toBeTruthy();
    view.rerender(<LanguageProvider locale="zh-CN"><ComposerFixture /></LanguageProvider>);
    expect(screen.getByRole("dialog", { name: "需要输入" })).toBe(dialog);
    expect(dialog.querySelector("input")).toBe(input);
    expect(input.value).toBe("改过且未提交的名称");
    expect(screen.getByText("用户原文：设置")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "确定" }));
    expect(await answer).toBe("改过且未提交的名称");
  });

  it("resolves the Source locale directory and keeps dynamic labels in their original language", () => {
    expect(resolveLocale(null, "zh-CN")).toBe("zh-CN");
    expect(resolveLocale(null, "zh_Hans_CN")).toBe("zh-CN");
    expect(resolveLocale(null, "zh-SG")).toBe("zh-CN");
    expect(resolveLocale(null, "zh-TW")).toBe("zh-TW");
    expect(resolveLocale(null, "fr-FR")).toBe("fr-FR");
    expect(resolveLocale("en-US", "zh-CN")).toBe("en-US");
    expect(resolveLocale("zh-CN", "en-US")).toBe("zh-CN");
    expect(translate("en-US", "打开 {name}", { name: "设置与日志.txt" })).toBe("Open 设置与日志.txt");
    expect(translate("en-US", "高")).toBe("High");
    expect(translate("en-US", "视口高度")).toBe("Viewport height");
    expect(translate("en-US", "回复详细程度")).toBe("Output detail");
  });

  it("has matching explicit keys and placeholders across all 52 catalog files with zero cross-module collisions", () => {
    expect(Object.keys(zh).sort()).toEqual(Object.keys(en).sort());
    expect(Object.keys(desktopZh).sort()).toEqual(Object.keys(desktopEn).sort());
    expect(Object.keys(processZh).sort()).toEqual(Object.keys(processEn).sort());
    expect(Object.keys(rootZh).sort()).toEqual(Object.keys(rootEn).sort());
    expect(Object.keys(appearanceZh).sort()).toEqual(Object.keys(appearanceEn).sort());

    const diskJsonFiles = fs.readdirSync(path.resolve(__dirname))
      .filter((file) => file.endsWith(".json") && !file.startsWith("source-"))
      .sort();
    const registeredFiles = I18N_CATALOG_MODULES
      .flatMap((mod) => [mod.enFile, mod.zhFile])
      .sort();
    expect(registeredFiles).toEqual(diskJsonFiles);

    for (const mod of I18N_CATALOG_MODULES) {
      const enKeys = Object.keys(mod.en).sort();
      const zhKeys = Object.keys(mod.zh).sort();
      expect(zhKeys, `${mod.name}: zh/en keys must match`).toEqual(enKeys);
      for (const key of enKeys) {
        const enPlaceholders = (mod.en[key].match(/\{(\w+)\}/g) ?? []).sort();
        const zhPlaceholders = (mod.zh[key].match(/\{(\w+)\}/g) ?? []).sort();
        expect(zhPlaceholders, `${mod.name}: placeholders mismatch for "${key}"`).toEqual(enPlaceholders);
      }
    }

    expect(findCatalogKeyCollisions()).toEqual([]);
  });

  it("AUDIT261204-I18N-01: preserves disambiguated translations and protects translate() against missing params or keys", () => {
    expect(translate("en-US", "代码")).toBe("Code");
    expect(translate("en-US", "路径")).toBe("Path");
    expect(translate("en-US", "提问")).toBe("Ask");
    expect(translate("en-US", "activity.questions")).toBe("Questions");
    expect(translate("zh-CN", "activity.questions")).toBe("提问");
    expect(translate("en-US", "分支")).toBe("Branch");
    expect(translate("en-US", "changes.branches")).toBe("Branches");
    expect(translate("zh-CN", "changes.branches")).toBe("分支");
    expect(translate("en-US", "无项目")).toBe("No project");
    expect(translate("en-US", "automations.projectNone")).toBe("None");
    expect(translate("zh-CN", "automations.projectNone")).toBe("无项目");
    expect(translate("en-US", "下载")).toBe("Downloads");
    expect(translate("en-US", "browser.permission.download")).toBe("Download");
    expect(translate("zh-CN", "browser.permission.download")).toBe("下载");
    expect(translate("en-US", "错误")).toBe("Error");
    expect(translate("en-US", "browser.console.errors")).toBe("Errors");
    expect(translate("zh-CN", "browser.console.errors")).toBe("错误");
    expect(translate("en-US", "警告")).toBe("Warning");
    expect(translate("en-US", "browser.console.warnings")).toBe("Warnings");
    expect(translate("zh-CN", "browser.console.warnings")).toBe("警告");
    expect(translate("en-US", "处理中")).toBe("Processing");
    expect(translate("en-US", "agent.working")).toBe("Working");
    expect(translate("zh-CN", "agent.working")).toBe("处理中");
    expect(translate("en-US", "已中断")).toBe("Interrupted");
    expect(translate("en-US", "已完成")).toBe("Completed");
    expect(translate("en-US", "部分完成")).toBe("Partially completed");
    expect(translate("en-US", "插件能力")).toBe("Capabilities");
    expect(translate("zh-CN", "插件能力")).toBe("能力");
    expect(translate("en-US", "自定义")).toBe("Custom");
    expect(translate("en-US", "sidebar.customize")).toBe("Customize");
    expect(translate("zh-CN", "sidebar.customize")).toBe("自定义");

    // Empty / missing / nullish placeholders never emit "undefined" or raw "{name}"
    expect(translate("en-US", "打开 {name}")).toBe("Open ");
    expect(translate("en-US", "打开 {name}", undefined)).toBe("Open ");
    expect(translate("en-US", "打开 {name}", null)).toBe("Open ");
    expect(translate("en-US", "打开 {name}", {})).toBe("Open ");
    expect(translate("en-US", "打开 {name}", { name: undefined as unknown as string })).toBe("Open ");
    expect(translate("en-US", "打开 {name}", { name: null as unknown as string })).toBe("Open ");
    expect(translate("zh-CN", "打开 {name}", { name: 0 })).toBe("打开 0");

    // Unknown runtime keys or unknown locales fall back safely without throwing
    expect(translate("en-US", "__nonexistent_runtime_key__" as TranslationKey)).toBe("__nonexistent_runtime_key__");
    expect(translate("en-US", undefined as unknown as TranslationKey)).toBe("");
    expect(translate("fr-FR" as Locale, "设置")).toBe("Settings");
  });

  it("localizes error messages, activity helpers, and locale HTTP headers for zh-CN and en-US", () => {
    expect(normalizeAgentErrorMessage("Invalid API key", { locale: "zh-CN" })).toBe(
      "模型鉴权失败，请检查 API Key 和模型设置。",
    );
    expect(normalizeAgentErrorMessage("Invalid API key", { locale: "en-US" })).toBe(
      translate("en-US", "模型鉴权失败，请检查 API Key 和模型设置。"),
    );
    expect(normalizeAgentErrorMessage("Invalid API key", { locale: "en-US" })).not.toMatch(/[\u4e00-\u9fff]/);
    expect(normalizeAgentErrorMessage("rate limit 429", { locale: "en-US" })).not.toMatch(/[\u4e00-\u9fff]/);
    expect(normalizeAgentErrorMessage("network timeout", { locale: "en-US" })).not.toMatch(/[\u4e00-\u9fff]/);

    const spawnRecord = {
      id: "tc-1",
      name: "spawn_agent",
      args: { role: "research" },
      status: "running" as const,
      result: "",
    };
    const readRecord = {
      id: "tc-2",
      name: "read_file",
      args: { path: "src/app.ts" },
      status: "success" as const,
      outputPreview: "line 1\nline 2\nline 3",
    };
    const zhT = ((k: TranslationKey, v?: Record<string, string | number>) => translate("zh-CN", k, v));
    const enT = ((k: TranslationKey, v?: Record<string, string | number>) => translate("en-US", k, v));
    expect(readableRecordLabel(spawnRecord, zhT)).toBe("启动子智能体");
    expect(readableRecordLabel(spawnRecord, enT)).toBe(translate("en-US", "启动子智能体"));
    expect(readableRecordLabel(spawnRecord, enT)).not.toMatch(/[\u4e00-\u9fff]/);
    expect(recordOutcomeMeta(readRecord, zhT)).toBe("3 行");
    expect(recordOutcomeMeta(readRecord, enT)).toBe("3 lines");

    expect(withLocaleHeader({ Authorization: "Bearer tok" }, "en-US")).toEqual({
      Authorization: "Bearer tok",
      "X-MiniCode-Locale": "en-US",
    });
    const hdrs = withLocaleHeader(new Headers({ Authorization: "Bearer tok" }), "en-US") as Headers;
    expect(hdrs.get("X-MiniCode-Locale")).toBe("en-US");
    expect(hdrs.get("Authorization")).toBe("Bearer tok");
  });
});
