import { describe, expect, it } from "vitest";
import { latestReasoningSummary, reasoningSummaryHeading } from "./reasoning-summary";
import type { ThinkingCellState } from "../chat/cells/cell-types";

describe("reasoning summary status", () => {
  it.each([
    ["**Checking source publication dates**", "Checking source publication dates"],
    ["**核对日期**\n\n对照发布页和来源。", "核对日期"],
    ["## First step\n\nNotes\n\n### Second step\n\nMore notes", "Second step"],
    ["**First step**\n\n**Second step**", "Second step"],
    ["**Checking**\n\nRead `package.json`", "Read package.json"],
    ["Read [the source](https://example.test)", "Read the source"],
    ["Thinking\n<!-- -->\n", "Thinking"],
    ["<!-- streaming comment", null],
    ["", null],
  ])("projects %j into one status", (content, expected) => {
    expect(reasoningSummaryHeading(content)).toBe(expected);
  });

  it("selects the latest summary and leaves commentary and raw reasoning separate", () => {
    const summary: ThinkingCellState = { kind: "thinking", id: "summary", source: "provider", providerReasoningType: "reasoning_summary_text",
      content: "**Checking dates**", createdAt: 1 };
    expect(latestReasoningSummary([
      summary,
      { ...summary, id: "commentary", source: "commentary", providerReasoningType: undefined, content: "I will check the dates." },
      { ...summary, id: "raw", providerReasoningType: "reasoning_content", content: "Raw provider text" },
      { ...summary, id: "empty", content: "<!-- -->" },
    ])).toBe("Checking dates");
    expect(latestReasoningSummary([summary, { ...summary, id: "new", content: "**核对来源**" }])).toBe("核对来源");
  });
});
