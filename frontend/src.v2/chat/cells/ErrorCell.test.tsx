/* @vitest-environment jsdom */

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import React from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ErrorCell } from "./ErrorCell";
import type { ErrorCellState } from "./cellTypes";

const links = vi.hoisted(() => ({ open: vi.fn(), copy: vi.fn(async () => true) }));
vi.mock("../../lib/open-preferred-target", () => ({ openPreferredWebLink: links.open }));
vi.mock("../../lib/clipboard", () => ({ copyText: links.copy }));

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

const base = (overrides: Partial<ErrorCellState> = {}): ErrorCellState => ({
  kind: "error",
  id: "err-1",
  title: "Something failed",
  message: "",
  recoverable: true,
  createdAt: 1,
  ...overrides,
});

describe("ErrorCell", () => {
  it("renders actual terminal model failures as the Source neutral standalone notice", () => {
    const view = render(<ErrorCell cell={base({ source: "agent", title: "请求失败", message: "The server is currently busy." })} />);
    expect(screen.getByRole("alert").className).toContain("error-cell-notice");
    expect(view.container.querySelector(".error-cell-danger")).toBeNull();
    expect(view.container.querySelector(".error-cell-header")).toBeNull();
    expect(screen.getByRole("alert").textContent).toContain("The server is currently busy.");
  });

  it.each(["agent", "network"] as const)("preserves the published %s error instead of replacing it with a category summary", (source) => {
    const message = "HTTP 401 Unauthorized: the project Reader cannot access this model.\n  More: https://example.com/errors/401?ref=public.";
    const view = render(<ErrorCell cell={base({ source, message: `<error>${message}</error>` })} />);
    expect(screen.getByRole("alert").textContent).toBe(`Something failed${message}`);
    expect(screen.getByRole("link").getAttribute("href")).toBe("https://example.com/errors/401?ref=public");
    expect(screen.getByRole("link").className).toContain("text-[var(--text-info)]");
    expect(view.container.querySelector(".error-cell-header")).toBeNull();
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("links bare HTTP(S) tokens while preserving the exact notice text, punctuation and inline layout", () => {
    const message = "See HTTPS://example.com/help?a=1&b=2 and (http://localhost:8080/details).";
    const view = render(<ErrorCell cell={base({ source: "agent", message })} conversationId="original" />);
    const anchors = screen.getAllByRole("link");
    expect(anchors.map(anchor => anchor.getAttribute("href"))).toEqual([
      "HTTPS://example.com/help?a=1&b=2", "http://localhost:8080/details",
    ]);
    expect(screen.getByRole("alert").textContent).toBe(`Something failed${message}`);
    expect(anchors.every(anchor => anchor.className.includes("no-underline"))).toBe(true);
    expect(view.container.querySelectorAll('[data-source-icon="system-error-inline"]')).toHaveLength(1);
    expect(view.container.querySelectorAll("svg")).toHaveLength(1);
    expect(view.container.querySelector("p")).toBeNull();
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("keeps all other inline tokens literal instead of interpreting Markdown, email, images or invalid URLs", () => {
    const message = [
      "[guide](https://example.com/markdown)", "<https://example.com/autolink>",
      "www.example.com", "person@example.com", "ftp://example.com/file", "javascript:alert(1)",
      "https://[invalid]", "`https://example.com/code`", "![image](https://example.com/image.png)",
      "**https://example.com/bold**",
    ].join(" | ");
    const view = render(<ErrorCell cell={base({ source: "network", message })} />);
    expect(screen.queryByRole("link")).toBeNull();
    expect(screen.getByRole("alert").textContent).toBe(`Something failed${message}`);
    expect(view.container.querySelector("img, code, strong")).toBeNull();
  });

  it("links distinct raw diagnostics without changing their whitespace or adding another control", () => {
    const message = "The request ended. See https://example.com/help.";
    const rawError = "Gateway detail:\n  https://example.com/request?id=abc  \nTrace retained.";
    const view = render(<ErrorCell cell={base({ source: "agent", message, rawError })} />);
    expect(screen.getAllByRole("link").map(anchor => anchor.textContent)).toEqual([
      "https://example.com/help", "https://example.com/request?id=abc",
    ]);
    expect(screen.getByRole("alert").textContent).toBe(`Something failed${message}${rawError}`);
    expect(view.container.querySelectorAll("br")).toHaveLength(1);
    expect(screen.queryByRole("button")).toBeNull();
  });

  it.each([
    { gesture: "ordinary", ctrlKey: false, metaKey: false, altKey: false, shiftKey: false },
    { gesture: "Control", ctrlKey: true, metaKey: false, altKey: false, shiftKey: false },
    { gesture: "Command", ctrlKey: false, metaKey: true, altKey: false, shiftKey: false },
    { gesture: "Option and Shift", ctrlKey: false, metaKey: false, altKey: true, shiftKey: true },
  ])("uses the existing web target consumer with the rendered owner and $gesture modifiers", ({ gesture: _gesture, ...modifiers }) => {
    render(<ErrorCell conversationId="original" cell={base({ source: "agent", message: "See https://example.com/help." })} />);
    expect(fireEvent.click(screen.getByRole("link"), modifiers)).toBe(false);
    expect(links.open).toHaveBeenCalledExactlyOnceWith("https://example.com/help", "original", modifiers);
  });

  it("strips model-facing <tool_use_error> / <error> markup from the message", () => {
    render(
      <ErrorCell
        cell={base({
          message: "<tool_use_error>Error: npm install failed</tool_use_error>",
        })}
      />,
    );
    // getByText throws if not found, so this asserts presence.
    expect(screen.getByText("Error: npm install failed")).toBeTruthy();
    expect(screen.queryByText(/tool_use_error/)).toBeNull();
  });

  it("renders a clean message unchanged", () => {
    render(<ErrorCell cell={base({ message: "File not found" })} />);
    expect(screen.getByText("File not found")).toBeTruthy();
  });

  it("omits the message block when purification leaves it empty", () => {
    const { container } = render(
      <ErrorCell cell={base({ message: "<error></error>" })} />,
    );
    expect(container.querySelector(".error-cell-message")).toBeNull();
  });

  it("uses native permission artwork and semantic recovery guidance", () => {
    const { container } = render(
      <ErrorCell
        cell={base({
          source: "permission",
          suggestedAction: "Allow access and retry",
        })}
      />,
    );

    const shield = container.querySelector('svg[data-source-icon="shield-exclamationmark-light-16"]');
    expect(shield).toBeTruthy();
    expect(shield?.getAttribute("viewBox")).toBe("0 0 16 16");
    expect(shield?.getAttribute("width")).toBe("16");
    expect(shield?.getAttribute("height")).toBe("16");
    expect(shield?.querySelector("path")).toBeTruthy();
    expect(container.querySelector(".lucide-lightbulb")).toBeTruthy();
    expect(screen.getByText("Allow access and retry")).toBeTruthy();
  });

  it("keeps the actual error without exposing the internal recoverability flag", () => {
    const recoverable = render(<ErrorCell cell={base({ recoverable: true })} />);
    expect(screen.queryByText("不可恢复")).toBeNull();
    recoverable.unmount();

    render(<ErrorCell cell={base({ recoverable: false })} />);
    expect(screen.queryByText("不可恢复")).toBeNull();
    expect(screen.getByText("Something failed")).toBeTruthy();
  });

  it("W11UI-02: renders guided diagnostics attribution and redacts secrets/paths when copying diagnostic report", async () => {
    const view = render(
      <ErrorCell
        cell={base({
          source: "agent",
          title: "认证失败",
          message: "HTTP 401 Unauthorized with Bearer secret_token_1234567890",
          rawError: "api_key=sk-1234567890abcdefghij at /Users/alice/workspace/secret.env",
        })}
        conversationId="conv-diag-1"
        turnId="turn-9"
        showSelfHealing
      />,
    );
    const panel = view.container.querySelector(".error-self-heal-panel");
    expect(panel?.getAttribute("data-error-category")).toBe("auth");
    fireEvent.click(screen.getByRole("button", { name: /查看诊断信息/ }));
    expect(view.container.querySelector('[data-error-diagnostics-panel="true"]')).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "复制诊断详情" }));
    expect(links.copy).toHaveBeenCalledTimes(1);
    const report = String(links.copy.mock.calls[0][0]);
    expect(report).toContain("category: auth");
    expect(report).toContain("thread_id: conv-diag-1");
    expect(report).toContain("turn_id: turn-9");
    expect(report).not.toContain("secret_token_1234567890");
    expect(report).not.toContain("sk-1234567890abcdefghij");
    expect(report).not.toContain("/Users/alice/");
    expect(report).toContain("[REDACTED]");
    expect(report).toContain("/Users/<redacted>");
  });

  it("W11UI-02: renders cross-app writer conflict recovery card with Retry and Fork actions", () => {
    const onRetry = vi.fn();
    const onFork = vi.fn();
    const view = render(
      <ErrorCell
        cell={base({ source: "agent", title: "写入冲突", message: "Thread open in another app" })}
        turnError={{ message: "Thread open in another app", writerConflict: true }}
        onRetry={onRetry}
        onFork={onFork}
        showSelfHealing
      />,
    );
    expect(view.container.querySelector('[data-error-recovery="writer-conflict"]')).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "重试" }));
    fireEvent.click(screen.getByRole("button", { name: "分叉新聊天" }));
    expect(onRetry).toHaveBeenCalledOnce();
    expect(onFork).toHaveBeenCalledOnce();
  });

  it("W11UI-02: renders overload auto-retry countdown and model-unavailable inline model switcher", () => {
    const onRetry = vi.fn();
    const onSwitchModel = vi.fn();
    const overloadView = render(
      <ErrorCell
        cell={base({ source: "agent", title: "服务过载", message: "HTTP 529 Server is overloaded" })}
        turnError={{ message: "HTTP 529 Server is overloaded", codexErrorInfo: "server_is_overloaded", retryAfterMs: 6000 }}
        onRetry={onRetry}
        allowAutoRetry
        showSelfHealing
      />,
    );
    expect(overloadView.container.querySelector('[data-error-recovery="overload-countdown"]')).toBeTruthy();
    expect(screen.getByRole("progressbar")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "立即重试" }));
    expect(onRetry).toHaveBeenCalledOnce();
    overloadView.unmount();

    const modelView = render(
      <ErrorCell
        cell={base({ source: "agent", title: "模型不可用", message: "Model not found: gpt-deprecated" })}
        turnError={{ message: "Model not found", codexErrorInfo: "model_not_found" }}
        currentModel="gpt-deprecated"
        availableModels={["gpt-deprecated", "gpt-5", "claude-sonnet-4"]}
        onSwitchModel={onSwitchModel}
        showSelfHealing
      />,
    );
    expect(modelView.container.querySelector('[data-error-recovery="model-unavailable"]')).toBeTruthy();
    fireEvent.change(screen.getByLabelText("选择替代模型"), { target: { value: "claude-sonnet-4" } });
    fireEvent.click(screen.getByRole("button", { name: "切换模型并重试" }));
    expect(onSwitchModel).toHaveBeenCalledWith("claude-sonnet-4");
  });

  it("W10FW3-03: resolves error-prefixed cell IDs from turnErrorRegistry without turnError prop, redacts expanded diagnostics, and blocks auto-retry on historical turns", async () => {
    const { recordTurnError, clearTurnErrorsForTests } = await import("../turnErrorRegistry");
    vi.useFakeTimers();
    const onRetry = vi.fn();
    recordTurnError("a_lookup_1", {
      message: "HTTP 529 Server is overloaded",
      codexErrorInfo: "server_is_overloaded",
      additionalDetails: "Authorization: Bearer sk-secret-abcdef1234567890 in /Users/alice/repo",
      retryAfterMs: 2000,
    });
    try {
      const view = render(
        <ErrorCell
          cell={base({ id: "error-a_lookup_1", source: "agent", title: "服务过载", message: "HTTP 529 Server is overloaded" })}
          onRetry={onRetry}
          showSelfHealing
        />,
      );
      // Historical/default allowAutoRetry=false MUST NOT render countdown progressbar or auto-fire onRetry (still keeps manual Retry button)
      expect(screen.queryByRole("progressbar")).toBeNull();
      expect(screen.getByRole("button", { name: "立即重试" })).toBeTruthy();
      vi.advanceTimersByTime(6000);
      expect(onRetry).not.toHaveBeenCalled();

      // Lookup succeeded without turnError prop -> diagnostic toggle is visible & expanded panel sanitizes secrets/paths
      fireEvent.click(screen.getByRole("button", { name: /查看诊断信息/ }));
      const panel = view.container.querySelector('[data-error-diagnostics-panel="true"]');
      expect(panel).toBeTruthy();
      expect(panel?.textContent).toContain("server_is_overloaded");
      expect(panel?.textContent).toContain("[REDACTED]");
      expect(panel?.textContent).toContain("/Users/<redacted>");
      expect(panel?.textContent).not.toContain("sk-secret-abcdef1234567890");
      expect(panel?.textContent).not.toContain("/Users/alice/");
      view.unmount();
    } finally {
      clearTurnErrorsForTests();
      vi.useRealTimers();
    }
  });

  it("W7FE1-07: renders role=alert and inline links on permission card, and generic inline Retry CTA for retryable network errors", () => {
    const onRetry = vi.fn();
    const permView = render(
      <ErrorCell
        cell={{
          kind: "error",
          id: "err-perm",
          message: "Permission required — see https://docs.example.com/auth",
          errorCode: "permission_denied",
          createdAt: 1,
        }}
      />,
    );
    const alert = permView.getByRole("alert");
    expect(alert.querySelector('a[href="https://docs.example.com/auth"]')).toBeTruthy();
    permView.unmount();

    const retryView = render(
      <ErrorCell
        cell={{
          kind: "error",
          id: "err-net",
          message: "Connection reset by peer",
          errorCode: "network_error",
          recoverable: true,
          createdAt: 2,
        }}
        onRetry={onRetry}
      />,
    );
    const retryBtn = retryView.getByRole("button", { name: /重试|Retry/ });
    fireEvent.click(retryBtn);
    expect(onRetry).toHaveBeenCalledOnce();
    retryView.unmount();
  });
});
