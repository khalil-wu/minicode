/* @vitest-environment jsdom */

import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { ThinkingCell } from "./ThinkingCell";
import type { ThinkingCellState } from "./cellTypes";

vi.hoisted(() => {
  Object.defineProperty(globalThis, "matchMedia", {
    configurable: true,
    writable: true,
    value: () => ({
      matches: false,
      media: "",
      onchange: null,
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
      dispatchEvent: () => false,
    }),
  });
});

afterEach(() => {
  cleanup();
});

const thinkingCell = (patch: Partial<ThinkingCellState>): ThinkingCellState => ({
  kind: "thinking",
  id: "thinking-1",
  content: "我先查一下昨天发生了什么新闻。",
  source: "model_preamble",
  createdAt: 1,
  ...patch,
});

describe("ThinkingCell", () => {
  it("preserves tool identifiers inside model-authored commentary", () => {
    render(<ThinkingCell cell={thinkingCell({
      source: "commentary",
      content: "已修复 `write_file` 的输入转换，下一步验证 `mcp__docs__lookup`。",
    })} />);
    expect(document.body.textContent).toContain("write_file");
    expect(document.body.textContent).toContain("mcp__docs__lookup");
  });
  it.each(["model_preamble", "commentary"] as const)("renders %s narration as plain ordered process text", (source) => {
    render(<ThinkingCell cell={thinkingCell({ source, isStreaming: true })} isStreaming />);
    expect(document.body.textContent).toContain("我先查一下昨天发生了什么新闻。");
    expect(document.querySelector(".thinking-cell-commentary")).toBeTruthy();
    expect(document.querySelector('[data-processing="true"]')).toBeNull();
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("shows provider reasoning immediately while streaming and removes it when settled", () => {
    const { rerender } = render(<ThinkingCell
      cell={thinkingCell({
        source: "provider",
        providerReasoningType: "reasoning_content",
        content: "Provider reasoning preview",
        isStreaming: true,
      })}
      isStreaming
    />);

    expect(document.body.textContent).toContain("Provider reasoning preview");
    expect(screen.queryByRole("button")).toBeNull();
    expect(document.querySelector(".thinking-cell-live")).toBeTruthy();
    expect(document.querySelector('.thinking-cell-live')?.getAttribute('data-processing')).toBe('true');

    rerender(<ThinkingCell
      cell={thinkingCell({
        source: "provider",
        providerReasoningType: "reasoning_content",
        content: "Provider reasoning preview",
        isStreaming: false,
      })}
    />);

    expect(document.body.textContent).not.toContain("Provider reasoning preview");
    expect(document.querySelector(".thinking-cell-live")).toBeNull();
  });

  it("does not retain completed provider reasoning", () => {
    render(<ThinkingCell cell={thinkingCell({
      source: "provider",
      providerReasoningType: "reasoning_content",
      content: "Provider reasoning preview",
    })} />);
    expect(document.body.textContent).toBe("");
  });

  it("preserves the literal provider summary record when its standalone cell settles", () => {
    const content = "**Fetching Beijing's Weather**\n\nChecking current conditions.";
    const { container, rerender } = render(<ThinkingCell cell={thinkingCell({
      source: "provider",
      providerReasoningType: "reasoning_summary_text",
      content,
      isStreaming: true,
    })} isStreaming />);

    const live = container.querySelector(".thinking-cell-summary")!;
    const primary = live.querySelector(".process-shimmer")!;
    expect(primary.firstChild?.textContent).toBe(content);
    const sweep = primary.querySelector(".process-shimmer-sweep")!;
    expect(sweep.getAttribute("aria-hidden")).toBe("true");
    expect(sweep.textContent).toBe(content);
    expect(live.querySelector("strong")).toBeNull();
    expect(live.getAttribute("data-processing")).toBe("true");

    rerender(<ThinkingCell cell={thinkingCell({
      source: "provider",
      providerReasoningType: "reasoning_summary_text",
      content,
      isStreaming: false,
    })} />);

    const settled = container.querySelector(".thinking-cell-summary")!;
    expect(settled.textContent).toBe(content);
    expect(settled.querySelector("strong")).toBeNull();
    expect(settled.querySelector(".process-shimmer-sweep")).toBeNull();
    expect(settled.getAttribute("data-streaming")).toBe("false");
    expect(settled.getAttribute("data-processing")).toBeNull();
  });

  it("keeps plain commentary/summary prose triggerless while collapsible thinking uses Codex 10px inset focus ring", () => {
    const { container } = render(<ThinkingCell cell={thinkingCell({ source: "model_preamble", content: "检查实现细节" })} />);
    expect(container.querySelector("button")).toBeNull();
    const agentLoopCss = fs.readFileSync(path.join(process.cwd(), "src.v2/agent-loop/styles/agent-loop.css"), "utf8");
    expect(agentLoopCss).toContain(".agent-loop-timeline-group-title:focus-visible");
    expect(agentLoopCss).toContain("border-radius: calc(.5rem * 1.25)");
    expect(agentLoopCss).toContain("box-shadow: inset 0 0 0 2px var(--focus-ring)");
  });

  it("FE-13: renders completed elapsed time for both multi-second and sub-second thinking cells", () => {
    const { container, rerender } = render(
      <ThinkingCell
        cell={thinkingCell({
          source: "provider",
          providerReasoningType: "reasoning_summary_text",
          content: "Analyzed the build pipeline.",
          createdAt: 1_000,
          completedAt: 4_500,
          durationMs: 3_500,
        })}
      />,
    );
    expect(container.querySelector('[data-thinking-elapsed="3s"]')).toBeTruthy();

    rerender(
      <ThinkingCell
        cell={thinkingCell({
          source: "provider",
          providerReasoningType: "reasoning_summary_text",
          content: "Quick check complete.",
          createdAt: 1_000,
          completedAt: 1_450,
          durationMs: 450,
        })}
      />,
    );
    expect(container.querySelector('[data-thinking-elapsed="<1s"]')).toBeTruthy();
  });
});
