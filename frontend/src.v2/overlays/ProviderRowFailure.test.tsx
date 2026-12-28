/* @vitest-environment jsdom */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LanguageProvider } from "../i18n";
import { ProviderRowFailure, ProviderRowStatus } from "./ProviderRowActions";
import * as toastModule from "./ToastContainer";

let originalClipboard: PropertyDescriptor | undefined;

beforeEach(() => {
  originalClipboard = Object.getOwnPropertyDescriptor(navigator, "clipboard");
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  if (originalClipboard) Object.defineProperty(navigator, "clipboard", originalClipboard);
  else Reflect.deleteProperty(navigator, "clipboard");
});

describe("ProviderRowFailure", () => {
  it("renders a two-layer failure card with outer alert, selectable safe summary, copy button, non-inference status, and retry", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    const onRetry = vi.fn();
    const { container } = render(
      <LanguageProvider locale="zh-CN">
        <ProviderRowFailure
          message="仅返回了缓存的模型列表，尚未完成实时连接验证，请重试。"
          busy={false}
          onRetry={onRetry}
        />
      </LanguageProvider>,
    );

    const alert = screen.getByRole("alert");
    expect(screen.getAllByRole("alert")).toHaveLength(1);
    const code = alert.querySelector("pre > code");
    expect(code?.textContent).toBe("仅返回了缓存的模型列表，尚未完成实时连接验证，请重试。");
    expect(alert.querySelector(".provider-row-test-error-details")).not.toBeNull();
    expect(alert.querySelector(".provider-row-test-error-footer")).not.toBeNull();
    expect(alert.textContent).toContain("模型列表检查失败");
    expect(alert.textContent).not.toContain("推理");

    const copyBtn = within(alert).getByRole("button", { name: "复制" });
    fireEvent.click(copyBtn);
    await waitFor(() => expect(writeText).toHaveBeenCalledExactlyOnceWith("仅返回了缓存的模型列表，尚未完成实时连接验证，请重试。"));
    await waitFor(() => expect(within(alert).getByRole("button", { name: "已复制" })).toBeTruthy());

    const retryBtn = within(alert).getByRole("button", { name: "重试" });
    fireEvent.click(retryBtn);
    expect(onRetry).toHaveBeenCalledOnce();
    expect(container.querySelector(".provider-row-test-error-pre")).not.toBeNull();
  });

  it("resets copied feedback after 2 seconds and only reports copied when clipboard succeeds", async () => {
    vi.useFakeTimers();
    const toastSpy = vi.spyOn(toastModule, "pushToast");
    const writeText = vi.fn()
      .mockRejectedValueOnce(new Error("Clipboard denied"))
      .mockResolvedValueOnce(undefined);
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });

    render(
      <LanguageProvider locale="zh-CN">
        <ProviderRowFailure message="模型发现失败 · HTTP 503" busy={false} onRetry={() => {}} />
      </LanguageProvider>,
    );

    const copyBtn = screen.getByRole("button", { name: "复制" });
    await act(async () => { fireEvent.click(copyBtn); });
    expect(screen.queryByRole("button", { name: "已复制" })).toBeNull();
    expect(toastSpy).toHaveBeenCalledWith(expect.stringContaining("失败"), "error", 3000);

    await act(async () => { fireEvent.click(copyBtn); });
    expect(screen.getByRole("button", { name: "已复制" })).toBeTruthy();
    await act(async () => { await vi.advanceTimersByTimeAsync(2100); });
    expect(screen.getByRole("button", { name: "复制" })).toBeTruthy();
    expect(writeText.mock.calls).toEqual([
      ["模型发现失败 · HTTP 503"],
      ["模型发现失败 · HTTP 503"],
    ]);
  });

  it("omits raw exceptions, URLs, credentials, JSON bodies, and arbitrary upstream text from both UI and clipboard", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });

    const { rerender } = render(
      <LanguageProvider locale="zh-CN">
        <ProviderRowFailure
          message={'模型发现失败 · HTTP 503 · Upstream body: {"error":"sk-live-secret-999"} · https://private.internal/v1/models?api_key=abc · Bearer tok_xyz · 可以重试 · 已保留手动输入的模型'}
          hint="Keep the manually configured model or retry model discovery later."
          busy={false}
          onRetry={() => {}}
        />
      </LanguageProvider>,
    );

    let alert = screen.getByRole("alert");
    let expected = "模型发现失败 · HTTP 503 · 可以重试 · 已保留手动输入的模型\nKeep the manually configured model or retry model discovery later.";
    expect(alert.querySelector("pre > code")?.textContent).toBe(expected);
    expect(alert.textContent).not.toContain("sk-live-secret-999");
    expect(alert.textContent).not.toContain("private.internal");
    expect(alert.textContent).not.toContain("tok_xyz");
    expect(alert.textContent).not.toContain("Upstream body");

    fireEvent.click(within(alert).getByRole("button", { name: "复制" }));
    await waitFor(() => expect(writeText).toHaveBeenLastCalledWith(expected));

    // Plain-text upstream prose with or without an HTTP prefix is omitted from UI and clipboard.
    rerender(
      <LanguageProvider locale="zh-CN">
        <ProviderRowFailure
          message="HTTP 401: Account ACME Corp suspended on cluster us-west-9"
          hint="Traceback (most recent call last): File /Users/dev/app.py"
          busy={false}
          onRetry={() => {}}
        />
      </LanguageProvider>,
    );

    alert = screen.getByRole("alert");
    expected = "HTTP 401 · 模型列表检查失败。";
    expect(alert.querySelector("pre > code")?.textContent).toBe(expected);
    expect(alert.textContent).not.toContain("ACME");
    expect(alert.textContent).not.toContain("Traceback");
    expect(alert.textContent).not.toContain("/Users/dev");
    fireEvent.click(within(alert).getByRole("button", { name: "复制" }));
    await waitFor(() => expect(writeText).toHaveBeenLastCalledWith(expected));

    rerender(
      <LanguageProvider locale="en-US">
        <ProviderRowFailure
          message="Account ACME Corp suspended on cluster us-west-9"
          busy={false}
          onRetry={() => {}}
        />
      </LanguageProvider>,
    );

    alert = screen.getByRole("alert");
    expected = "Model list check failed.";
    expect(alert.querySelector("pre > code")?.textContent).toBe(expected);
    expect(alert.textContent).not.toContain("ACME");
    expect(alert.textContent).not.toContain("us-west-9");
    fireEvent.click(within(alert).getByRole("button", { name: "Copy" }));
    await waitFor(() => expect(writeText).toHaveBeenLastCalledWith(expected));

    // Deduplicates identical hint already contained in message.
    rerender(
      <LanguageProvider locale="en-US">
        <ProviderRowFailure
          message="Model discovery failed. · HTTP 429 · Keep the manually configured model or retry model discovery later."
          hint="Keep the manually configured model or retry model discovery later."
          busy
          onRetry={() => {}}
        />
      </LanguageProvider>,
    );
    alert = screen.getByRole("alert");
    expected = "Model discovery failed. · HTTP 429 · Keep the manually configured model or retry model discovery later.";
    expect(alert.querySelector("pre > code")?.textContent).toBe(expected);
    expect(alert.textContent).toContain("Model list check failed.");
    expect(alert.textContent?.toLowerCase()).not.toContain("inference");
    expect((within(alert).getByRole("button", { name: "Retry" }) as HTMLButtonElement).disabled).toBe(true);

    // Preserves localized labels produced by real i18n keys, while omitting unknown foreign prose.
    rerender(
      <LanguageProvider locale="en-US">
        <ProviderRowFailure
          message="Authentication failed · HTTP 401"
          hint="You can try again"
          busy={false}
          onRetry={() => {}}
        />
      </LanguageProvider>,
    );
    alert = screen.getByRole("alert");
    expect(alert.querySelector("pre > code")?.textContent).toBe("Authentication failed · HTTP 401\nYou can try again");

    rerender(
      <LanguageProvider locale="en-US">
        <ProviderRowFailure
          message="認証に失敗しました · HTTP 401"
          hint="Service temporairement indisponible"
          busy={false}
          onRetry={() => {}}
        />
      </LanguageProvider>,
    );
    alert = screen.getByRole("alert");
    expected = "HTTP 401";
    expect(alert.querySelector("pre > code")?.textContent).toBe(expected);
    expect(alert.textContent).not.toContain("認証に失敗しました");
    expect(alert.textContent).not.toContain("temporairement");
    fireEvent.click(within(alert).getByRole("button", { name: "Copy" }));
    await waitFor(() => expect(writeText).toHaveBeenLastCalledWith(expected));
  });

  it("avoids repeating model-list wording in ProviderRowStatus title while keeping the non-inference note", () => {
    const { rerender } = render(
      <LanguageProvider locale="zh-CN">
        <ProviderRowStatus status="passed" message="连接成功（11 ms）· 模型列表接口可访问" />
      </LanguageProvider>,
    );
    expect(screen.getByRole("status").getAttribute("title")).toBe("连接成功（11 ms）· 模型列表接口可访问（未执行推理回合）");

    rerender(
      <LanguageProvider locale="zh-CN">
        <ProviderRowStatus status="passed" message="已连接" />
      </LanguageProvider>,
    );
    expect(screen.getByRole("status").getAttribute("title")).toBe("已连接（模型列表可达性检查，未执行推理回合）");

    rerender(
      <LanguageProvider locale="en-US">
        <ProviderRowStatus status="passed" message="Connected (11 ms) · Model list endpoint reachable" />
      </LanguageProvider>,
    );
    expect(screen.getByRole("status").getAttribute("title")).toBe("Connected (11 ms) · Model list endpoint reachable (not an inference turn)");
  });

  it("ignores stale clipboard completion after the displayed failure summary changes", async () => {
    let resolveFirst!: () => void;
    const writeText = vi.fn().mockImplementationOnce(
      () => new Promise<void>((resolve) => { resolveFirst = resolve; }),
    );
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });

    const { rerender } = render(
      <LanguageProvider locale="zh-CN">
        <ProviderRowFailure message="HTTP 503" busy={false} onRetry={() => {}} />
      </LanguageProvider>,
    );

    fireEvent.click(screen.getByRole("button", { name: "复制" }));
    rerender(
      <LanguageProvider locale="zh-CN">
        <ProviderRowFailure message="HTTP 429" busy={false} onRetry={() => {}} />
      </LanguageProvider>,
    );
    await act(async () => { resolveFirst(); });
    expect(screen.getByRole("button", { name: "复制" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "已复制" })).toBeNull();
  });

  it("moves failure card styles into ProviderRowFailure.css and leaves ProviderTab.css free of them", () => {
    const failureCss = readFileSync(resolve(process.cwd(), "src.v2/overlays/ProviderRowFailure.css"), "utf8");
    const tabCss = readFileSync(resolve(process.cwd(), "src.v2/overlays/ProviderTab.css"), "utf8");
    expect(failureCss).toContain("margin: 0 16px 16px;");
    expect(failureCss).toMatch(/\.provider-settings\s+\.provider-card-actions\s+\.settings-action-button\.provider-actions-trigger\s*\{[^}]*width:\s*28px;[^}]*height:\s*28px;[^}]*min-width:\s*28px;[^}]*min-height:\s*28px;[^}]*padding:\s*0;[^}]*border:\s*0;[^}]*border-radius:\s*6px;/s);
    expect(failureCss).toMatch(/\.provider-settings\s+\.provider-row-test-error\s+\.settings-action-button\.provider-row-copy-button\s*\{[^}]*width:\s*24px;[^}]*height:\s*24px;[^}]*min-width:\s*24px;[^}]*min-height:\s*24px;[^}]*border:\s*0;/s);
    expect(failureCss).toContain(".provider-row-test-error-details");
    expect(failureCss).toContain(".provider-row-test-error-pre");
    expect(failureCss).toContain(".provider-row-test-error-footer");
    expect(failureCss).toContain(".provider-row-retry-button");
    expect(failureCss).toContain("user-select: text");
    expect(tabCss).not.toContain(".provider-row-test-error");
    expect(tabCss).not.toContain(".provider-row-retry-button");
    // ghostActive alignment (upstream tN: hover/open -> ghost-hover 8%/12%, active -> ghost-active 12%/16%)
    expect(tabCss).toMatch(/\.provider-settings\s+\.provider-actions-trigger:hover:not\(:disabled\),\s*\.provider-settings\s+\.provider-actions-trigger\[aria-expanded="true"\]\s*\{[^}]*8%,\s*transparent\)[^}]*12%,\s*transparent\)/s);
    expect(tabCss).toMatch(/\.provider-settings\s+\.provider-actions-trigger:active:not\(:disabled\)\s*\{[^}]*12%,\s*transparent\)[^}]*16%,\s*transparent\)/s);
    expect(failureCss).toMatch(/\.provider-actions-trigger:hover:not\(:disabled\),\s*\.provider-settings\s+\.provider-card-actions\s+\.settings-action-button\.provider-actions-trigger\[aria-expanded="true"\]\s*\{[^}]*8%,\s*transparent\)[^}]*12%,\s*transparent\)/s);
    expect(failureCss).toMatch(/\.provider-actions-trigger:active:not\(:disabled\)\s*\{[^}]*12%,\s*transparent\)[^}]*16%,\s*transparent\)/s);
  });
});
