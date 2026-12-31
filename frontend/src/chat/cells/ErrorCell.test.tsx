/* @vitest-environment jsdom */

import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import React from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ErrorCell } from "./ErrorCell";
import type { ErrorCellState } from "./cell-types";
import { useAppStore } from "../../stores";

const links = vi.hoisted(() => ({ open: vi.fn(), copy: vi.fn(async () => true) }));
vi.mock("../../lib/open-preferred-target", () => ({ openPreferredWebLink: links.open }));
vi.mock("../../lib/clipboard", () => ({ copyText: links.copy }));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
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
    // Codex guided diagnostics is the only entry for a failed turn; no recovery action is invented.
    expect(screen.getAllByRole("button").map((button) => button.textContent)).toEqual(["查看诊断信息"]);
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
    // Codex guided diagnostics is the only entry for a failed turn; no recovery action is invented.
    expect(screen.getAllByRole("button").map((button) => button.textContent)).toEqual(["查看诊断信息"]);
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
    // Codex guided diagnostics is the only entry for a failed turn; no recovery action is invented.
    expect(screen.getAllByRole("button").map((button) => button.textContent)).toEqual(["查看诊断信息"]);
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

  it("checks only on expansion, ignores stale results and copies the same incident shown in the panel", async () => {
    let finish!: (body: unknown) => void;
    const readStatus = vi.fn().mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }))
      .mockResolvedValue({ incidents: [{ name: "Codex latency", status: "identified", created_at: "2026-12-31T10:00:00Z" }] });
    vi.stubGlobal("__MINICODE_RUNTIME__", { desktop: { readGuidedDiagnosticsStatus: readStatus } });
    render(<ErrorCell cell={base({ source: "agent", message: "Something odd", createdAt: Date.UTC(2026, 11, 31, 10) })} />);
    expect(readStatus).not.toHaveBeenCalled();
    const open = () => fireEvent.click(screen.getByRole("button", { name: "查看诊断信息" }));
    open();
    expect(screen.getByText("正在检查诊断信息…")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "隐藏诊断信息" }));
    open();
    const panel = await screen.findByTestId("guided-diagnostics-panel");
    expect(readStatus.mock.calls).toEqual([[], []]);
    finish({ incidents: [] });
    await Promise.resolve();
    expect(panel.textContent).toContain("平台故障");
    expect(panel.textContent).toContain("OpenAI 状态可能存在相关事件：Codex latency");
    fireEvent.click(screen.getByRole("button", { name: /复制诊断详情/ }));
    await waitFor(() => expect(links.copy).toHaveBeenCalledTimes(1));
    expect((links.copy.mock.calls[0] as unknown as [string])[0]).toContain("OpenAI 状态：可能相关的事件：Codex latency");
    const feedback = await import("../../lib/feedback-diagnostics-navigation");
    try {
      fireEvent.click(screen.getByRole("button", { name: "报告问题" }));
      expect(feedback.getFeedbackDiagnosticsState()).toEqual({
        open: true, initialCategory: "bug", initialSummary: "Something odd",
      });
    } finally {
      feedback.closeFeedbackDiagnosticsModal();
    }
  });

  it("renders Codex guided diagnostics with local classification, technical details and handoff copy", async () => {
    render(
      <ErrorCell
        cell={base({ id: "error-auth", source: "agent", title: "请求失败", message: "HTTP 401 Unauthorized", createdAt: Date.UTC(2026, 11, 31, 10, 0, 0) })}
        conversationId="conv-auth"
        turnId="turn-auth"
        messageId="msg-auth"
        turnError={{ message: "HTTP 401 Unauthorized", codexErrorInfo: "unauthorized", additionalDetails: "Provider request details" }}
      />,
    );
    expect(screen.queryByTestId("guided-diagnostics-panel")).toBeNull();
    const toggle = screen.getByRole("button", { name: "查看诊断信息" });
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(toggle);
    const hide = screen.getByRole("button", { name: "隐藏诊断信息" });
    expect(hide.getAttribute("aria-expanded")).toBe("true");
    const panel = await screen.findByTestId("guided-diagnostics-panel");
    expect(panel.textContent).toContain("身份验证");
    expect(panel.textContent).toContain("你可能需要重新登录或切换工作空间");
    expect(panel.textContent).toContain("退出登录后重新登录");
    expect(panel.textContent).toContain("无法查询 OpenAI 状态，因此仅使用本地错误详情");
    const technical = panel.querySelector(".guided-diagnostics-technical")!;
    expect(technical.hasAttribute("hidden")).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "技术详情" }));
    expect(technical.hasAttribute("hidden")).toBe(false);
    expect(panel.textContent).toContain("已检查的证据");
    expect(panel.textContent).toContain("匹配信号：HTTP 401 或未授权");
    expect(panel.textContent).toContain("2026-12-31T10:00:00.000Z");
    expect(panel.textContent).toContain("conv-auth");
    expect(panel.textContent).toContain("turn-auth");
    expect(panel.textContent).toContain("错误代码：unauthorized");
    expect(panel.textContent).toContain("失败上下文与检查项");
    expect(panel.textContent).toContain("本地错误分类已完成");
    expect(panel.textContent).toContain("应用提供的错误详情已检查");
    fireEvent.click(screen.getByRole("button", { name: /复制诊断详情/ }));
    await waitFor(() => expect(links.copy).toHaveBeenCalledTimes(1));
    const [handoff, subject, success] = links.copy.mock.calls[0] as unknown as [string, string, string];
    expect(handoff).toContain("诊断信息交接");
    expect(handoff).toContain("用户可见错误：HTTP 401 Unauthorized");
    expect(handoff).toContain("诊断类别：身份验证");
    expect(handoff).toContain("OpenAI 状态：无法检查；已改用本地错误详情");
    expect(handoff).toContain("已脱敏证据：");
    expect(handoff).toContain("匹配的信号：HTTP 401 或未授权");
    expect(handoff).toContain("推荐后续步骤：退出登录后重新登录");
    expect(subject).toBe("复制诊断详情");
    expect(success).toBe("已复制诊断详情");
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
      />,
    );
    expect(view.container.querySelector('[data-error-recovery="writer-conflict"]')).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "重试" }));
    fireEvent.click(screen.getByRole("button", { name: "分叉新聊天" }));
    expect(onRetry).toHaveBeenCalledOnce();
    expect(onFork).toHaveBeenCalledOnce();
  });

  it("W11UI-02: renders overload retry and delegates model selection to the registered composer picker", () => {
    const onRetry = vi.fn();
    const onChooseModel = vi.fn();
    const overloadView = render(
      <ErrorCell
        cell={base({ source: "agent", title: "服务过载", message: "HTTP 529 Server is overloaded" })}
        turnError={{ message: "HTTP 529 Server is overloaded", codexErrorInfo: "server_is_overloaded", retryAfterMs: 6000 }}
        onRetry={onRetry}
        allowAutoRetry
      />,
    );
    expect(overloadView.container.querySelector('[data-error-recovery="overload-countdown"]')).toBeTruthy();
    expect(screen.queryByRole("progressbar")).toBeNull();
    expect(screen.getByRole("button", { name: "10 秒后重试" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "10 秒后重试" }));
    expect(onRetry).toHaveBeenCalledOnce();
    overloadView.unmount();

    const modelView = render(
      <ErrorCell
        cell={base({ source: "agent", title: "模型不可用", message: "Model not found: gpt-deprecated" })}
        turnError={{ message: "Model not found", codexErrorInfo: "model_not_found" }}
        onChooseModel={onChooseModel}
      />,
    );
    expect(modelView.container.querySelector('[data-error-recovery="model-unavailable"]')).toBeTruthy();
    expect(screen.queryByRole("combobox")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "选择其他模型" }));
    expect(onChooseModel).toHaveBeenCalledTimes(1);
  });

  it("W10FW3-03: resolves error-prefixed cell IDs from turnErrorRegistry without turnError prop, does not invent diagnostics, and blocks auto-retry on historical turns", async () => {
    const { recordTurnError, clearTurnErrorsForTests } = await import("../turn-error-registry");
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
          />,
      );
      // Historical/default allowAutoRetry=false MUST NOT render a countdown or auto-fire onRetry (still keeps manual Retry button)
      expect(screen.queryByRole("progressbar")).toBeNull();
      expect(screen.queryByText(/秒后重试/)).toBeNull();
      expect(screen.getByRole("button", { name: "重试" })).toBeTruthy();
      vi.advanceTimersByTime(6000);
      expect(onRetry).not.toHaveBeenCalled();

      // Structured details feed Codex guided diagnostics; the panel stays closed
      // until requested and its sanitized evidence never leaks secrets or paths.
      fireEvent.click(screen.getByRole("button", { name: /查看诊断信息/ }));
      expect(screen.getByRole("button", { name: /隐藏诊断信息/ })).toBeTruthy();
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      const guidedPanel = screen.getByTestId("guided-diagnostics-panel");
      fireEvent.click(screen.getByRole("button", { name: "技术详情" }));
      expect(guidedPanel.textContent).toContain("原因未知");
      expect(guidedPanel.textContent).not.toContain("sk-secret");
      expect(guidedPanel.textContent).not.toContain("/Users/alice");
      expect(view.container.querySelector('[data-error-diagnostics-panel="true"]')).toBeNull();
      view.unmount();
    } finally {
      clearTurnErrorsForTests();
      vi.useRealTimers();
    }
  });

  it("does not fabricate an auto-retry countdown for exhausted terminal HTTP 429 errors without retryAfterMs", () => {
    vi.useFakeTimers();
    const onRetry = vi.fn();
    try {
      const view = render(
        <ErrorCell
          cell={base({
            id: "error-terminal-429",
            source: "agent",
            title: "请求失败",
            message: "HTTP 429: Controlled provider remained rate-limited",
          })}
          turnError={{
            message: "HTTP 429: Controlled provider remained rate-limited",
            codexErrorInfo: "rate_limit",
          }}
          allowAutoRetry
          onRetry={onRetry}
        />,
      );
      expect(screen.queryByRole("progressbar")).toBeNull();
      expect(screen.queryByText(/秒后重试/)).toBeNull();
      expect(screen.getByRole("button", { name: "重试" })).toBeTruthy();
      vi.advanceTimersByTime(15000);
      expect(onRetry).not.toHaveBeenCalled();
      view.unmount();
    } finally {
      vi.useRealTimers();
    }
  });

  it("auto-retries once on the Codex capacity delay sequence (10s) and clears live failure state", async () => {
    const { isLiveTurnFailure, recordTurnError, clearTurnErrorsForTests } = await import("../turn-error-registry");
    const { act } = await import("@testing-library/react");
    vi.useFakeTimers();
    const onRetry = vi.fn();
    recordTurnError("a_live_retry_1", {
      message: "HTTP 529 Server is overloaded",
      codexErrorInfo: "server_is_overloaded",
      retryAfterMs: 2000,
    }, { live: true });
    try {
      expect(isLiveTurnFailure("a_live_retry_1")).toBe(true);
      const view = render(
        <ErrorCell
          cell={base({
            id: "error-a_live_retry_1",
            source: "agent",
            title: "服务过载",
            message: "HTTP 529 Server is overloaded",
          })}
          messageId="a_live_retry_1"
          allowAutoRetry
          onRetry={onRetry}
        />,
      );
      expect(screen.getByRole("button", { name: "10 秒后重试" })).toBeTruthy();
      for (let second = 0; second < 9; second += 1) {
        await act(async () => {
          vi.advanceTimersByTime(1000);
        });
      }
      expect(screen.getByRole("button", { name: "1 秒后重试" })).toBeTruthy();
      expect(onRetry).not.toHaveBeenCalled();
      await act(async () => {
        vi.advanceTimersByTime(1000);
      });
      expect(onRetry).toHaveBeenCalledOnce();
      expect(isLiveTurnFailure("a_live_retry_1")).toBe(false);
      await act(async () => {
        vi.advanceTimersByTime(10000);
      });
      expect(onRetry).toHaveBeenCalledOnce();
      view.unmount();
    } finally {
      clearTurnErrorsForTests();
      vi.useRealTimers();
    }
  });

  it.each([
    { prior: 1, expected: "30 秒后重试" },
    { prior: 2, expected: "120 秒后重试" },
    { prior: 3, expected: "300 秒后重试" },
  ])("escalates the capacity retry countdown after $prior consecutive capacity failure(s)", async ({ prior, expected }) => {
    const { clearTurnErrorsForTests } = await import("../turn-error-registry");
    const previous = Array.from({ length: prior }, (_, index) => ({
      id: `failed-${index}`,
      role: "assistant" as const,
      content: "",
      terminalStatus: "failed" as const,
      failureMessage: "HTTP 529 Server is overloaded",
      turnError: { message: "HTTP 529 Server is overloaded", codexErrorInfo: "server_is_overloaded" },
      artifacts: [],
      timestamp: index,
    }));
    useAppStore.setState({
      conversationId: "capacity-conv",
      messages: [
        ...previous,
        { id: "current-error", role: "assistant", content: "", terminalStatus: "failed", artifacts: [], timestamp: 99 },
      ],
    });
    try {
      const view = render(
        <ErrorCell
          cell={base({ id: "error-current-error", source: "agent", title: "服务过载", message: "HTTP 529 Server is overloaded" })}
          conversationId="capacity-conv"
          messageId="current-error"
          allowAutoRetry
          onRetry={vi.fn()}
        />,
      );
      expect(screen.getByRole("button", { name: expected })).toBeTruthy();
      view.unmount();
    } finally {
      clearTurnErrorsForTests();
      useAppStore.setState({ messages: [] });
    }
  });

  it("offers no automatic countdown once the capacity retry sequence is exhausted", () => {
    const previous = Array.from({ length: 4 }, (_, index) => ({
      id: `failed-${index}`,
      role: "assistant" as const,
      content: "",
      terminalStatus: "failed" as const,
      failureMessage: "HTTP 529 Server is overloaded",
      turnError: { message: "HTTP 529 Server is overloaded", codexErrorInfo: "server_is_overloaded" },
      artifacts: [],
      timestamp: index,
    }));
    useAppStore.setState({
      conversationId: "capacity-exhausted",
      messages: [...previous, { id: "current-error", role: "assistant", content: "", terminalStatus: "failed", artifacts: [], timestamp: 99 }],
    });
    try {
      render(
        <ErrorCell
          cell={base({ id: "error-current-error", source: "agent", title: "服务过载", message: "HTTP 529 Server is overloaded" })}
          conversationId="capacity-exhausted"
          messageId="current-error"
          allowAutoRetry
          onRetry={vi.fn()}
        />,
      );
      expect(screen.queryByText(/秒后重试/)).toBeNull();
      expect(screen.getByRole("button", { name: "重试" })).toBeTruthy();
    } finally {
      useAppStore.setState({ messages: [] });
    }
  });

  it("disables automatic capacity retries when the backend capability is off", () => {
    useAppStore.setState({ runtimeCapabilities: { feature_flags: { capacity_error_retries: { enabled: false } } } });
    try {
      render(
        <ErrorCell
          cell={base({ source: "agent", title: "服务过载", message: "HTTP 529 Server is overloaded" })}
          allowAutoRetry
          onRetry={vi.fn()}
        />,
      );
      expect(screen.queryByText(/秒后重试/)).toBeNull();
      expect(screen.getByRole("button", { name: "重试" })).toBeTruthy();
    } finally {
      useAppStore.setState({ runtimeCapabilities: null });
    }
  });

  it("shows the Codex context-window review and triggers context.compact with requested/failed states", async () => {
    const onCompact = vi.fn().mockResolvedValueOnce(true);
    const view = render(
      <ErrorCell
        cell={base({ source: "agent", title: "请求失败", message: "context_length_exceeded: prompt is too long" })}
        turnError={{ message: "context_length_exceeded", codexErrorInfo: "contextWindowExceeded" }}
        onRetry={vi.fn()}
        onCompact={onCompact}
      />,
    );
    const panel = view.container.querySelector('[data-error-recovery="context-window"]');
    expect(panel).toBeTruthy();
    expect(screen.getByText("此聊天已达到模型的上下文上限。")).toBeTruthy();
    const compact = screen.getByRole("button", { name: "压缩聊天" });
    fireEvent.click(compact);
    expect(onCompact).toHaveBeenCalledOnce();
    expect(await screen.findByRole("button", { name: "已请求压缩" })).toHaveProperty("disabled", true);
    view.unmount();

    const failingCompact = vi.fn().mockResolvedValueOnce(false);
    render(
      <ErrorCell
        cell={base({ source: "agent", title: "请求失败", message: "context_length_exceeded" })}
        onRetry={vi.fn()}
        onCompact={failingCompact}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "压缩聊天" }));
    expect(await screen.findByText("未能压缩此聊天。请重试，或用更简短的请求开始新聊天。")).toBeTruthy();
    expect(screen.getByRole("button", { name: "压缩聊天" })).toHaveProperty("disabled", false);
  });

  it("uses Codex English copy for context window and capacity retry controls", async () => {
    const { LanguageProvider } = await import("../../i18n");
    const view = render(
      <LanguageProvider locale="en-US">
        <ErrorCell
          cell={base({ source: "agent", title: "Request failed", message: "context_length_exceeded" })}
          onRetry={vi.fn()}
          onCompact={vi.fn().mockResolvedValue(true)}
        />
      </LanguageProvider>,
    );
    expect(screen.getByText("This chat reached the model’s context limit.")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Compact chat" })).toBeTruthy();
    view.unmount();

    render(
      <LanguageProvider locale="en-US">
        <ErrorCell
          cell={base({ source: "agent", title: "Overloaded", message: "HTTP 529 Server is overloaded" })}
          allowAutoRetry
          onRetry={vi.fn()}
        />
      </LanguageProvider>,
    );
    expect(screen.getByRole("button", { name: "Retry in 10s" })).toBeTruthy();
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
