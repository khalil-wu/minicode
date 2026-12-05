/* @vitest-environment jsdom */

import { beforeEach, describe, expect, it } from "vitest";
import {
  PROMPT_HISTORY_LIMIT,
  PROMPT_HISTORY_MAX_SCOPES,
  PROMPT_HISTORY_STORAGE_KEY,
  appendPromptHistory,
  clearPromptHistory,
  promptHistoryScopeKey,
  promptHistoryWorkspaceKey,
  readPromptHistory,
  readPromptHistoryEntries,
} from "./prompt-history";

describe("prompt history", () => {
  beforeEach(() => localStorage.clear());

  it("shares history between a workspace and its managed worktree", () => {
    appendPromptHistory("C:\\Desktop\\MiniCode", "inspect the parser");
    expect(readPromptHistory("C:\\Desktop\\MiniCode\\.minicode\\worktrees\\conv_abc123"))
      .toEqual(["inspect the parser"]);
  });

  it("deduplicates newest prompts, bounds storage, and clears per workspace", () => {
    for (let index = 0; index < PROMPT_HISTORY_LIMIT + 5; index += 1) {
      appendPromptHistory("C:\\Repo", `prompt ${index}`);
    }
    appendPromptHistory("C:\\Repo", "prompt 10");
    expect(readPromptHistory("C:\\Repo")).toHaveLength(PROMPT_HISTORY_LIMIT);
    expect(readPromptHistory("C:\\Repo")[0]).toBe("prompt 10");
    appendPromptHistory("D:\\Other", "other");
    clearPromptHistory("C:\\Repo");
    expect(readPromptHistory("C:\\Repo")).toEqual([]);
    expect(readPromptHistory("D:\\Other")).toEqual(["other"]);
  });

  it("normalizes Windows workspace keys case-insensitively", () => {
    expect(promptHistoryWorkspaceKey("C:\\Desktop\\MiniCode"))
      .toBe(promptHistoryWorkspaceKey("c:/desktop/minicode/"));
  });

  it("isolates read, append, and clear per conversation within the same workspace and falls back when unowned", () => {
    const scopeA = { conversationId: "conv-A", workspaceRoot: "C:\\Project" };
    const scopeAWorktree = { conversationId: "conv-A", workspaceRoot: "C:\\Project\\.minicode\\worktrees\\conv_a" };
    const scopeB = { conversationId: "conv-B", workspaceRoot: "C:\\Project" };
    const draftScope = { conversationId: null, workspaceRoot: "C:\\Project" };
    const globalScope = { conversationId: "", workspaceRoot: "" };

    expect(promptHistoryScopeKey(scopeA)).toBe("conv:conv-A");
    expect(promptHistoryScopeKey(scopeAWorktree)).toBe("conv:conv-A");
    expect(promptHistoryScopeKey(scopeB)).toBe("conv:conv-B");
    expect(promptHistoryScopeKey(draftScope)).toBe(promptHistoryWorkspaceKey("C:\\Project"));
    expect(promptHistoryScopeKey(globalScope)).toBe("global");

    appendPromptHistory(scopeA, "prompt from A");
    appendPromptHistory(scopeB, "prompt from B");
    expect(readPromptHistory(scopeA)).toEqual(["prompt from A"]);
    expect(readPromptHistory(scopeAWorktree)).toEqual(["prompt from A"]);
    expect(readPromptHistory(scopeB)).toEqual(["prompt from B"]);
    expect(readPromptHistory(draftScope)).toEqual([]);

    clearPromptHistory(scopeB);
    expect(readPromptHistory(scopeB)).toEqual([]);
    expect(readPromptHistory(scopeA)).toEqual(["prompt from A"]);
  });

  it("W7FE1-03: stores all scopes in one key with 100-scope LRU eviction, migrates v1 keys, and preserves rich documents", () => {
    localStorage.setItem("minicode.prompt-history.v1:conv:legacy-1", JSON.stringify(["legacy prompt"]));
    expect(readPromptHistory({ conversationId: "legacy-1" })).toEqual(["legacy prompt"]);
    expect(localStorage.getItem("minicode.prompt-history.v1:conv:legacy-1")).toBeNull();
    expect(localStorage.getItem(PROMPT_HISTORY_STORAGE_KEY)).toBeTruthy();

    // Preserve global scope while evicting least-recently-used non-global scopes beyond 100.
    appendPromptHistory("", "global-pinned");
    for (let index = 0; index < PROMPT_HISTORY_MAX_SCOPES + 10; index += 1) {
      appendPromptHistory({ conversationId: `conv-${index}` }, `entry-${index}`);
    }
    expect(readPromptHistory("")).toEqual(["global-pinned"]);
    expect(readPromptHistory({ conversationId: "conv-0" })).toEqual([]);
    expect(readPromptHistory({ conversationId: `conv-${PROMPT_HISTORY_MAX_SCOPES + 9}` })).toEqual([
      `entry-${PROMPT_HISTORY_MAX_SCOPES + 9}`,
    ]);
    expect(localStorage.length).toBe(1);

    // Rich composer document metadata survives round-trip.
    const richDoc = {
      markdown: "Check @src/app.ts",
      document: { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "Check @src/app.ts" }] }] },
    };
    appendPromptHistory({ conversationId: "conv-rich", workspaceRoot: "C:\\Repo" }, "Check @src/app.ts", {
      document: richDoc,
    });
    const entries = readPromptHistoryEntries({ conversationId: "conv-rich", workspaceRoot: "C:\\Repo" });
    expect(entries[0]).toMatchObject({
      text: "Check @src/app.ts",
      document: expect.objectContaining({ markdown: "Check @src/app.ts" }),
    });
  });
});
