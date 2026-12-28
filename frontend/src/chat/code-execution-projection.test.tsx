/* @vitest-environment jsdom */
import { afterEach, expect, it } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { hydrateMessages } from "./transcript-hydration";
import { projectMessagesToTurns } from "./chat-surface-state";
import { HistoryCellRenderer } from "./components/ChatTurn";
import { recordStreamingProgressUpdate, recordStreamingToolUpdate } from "../lib/message-changes";
import type { ChatMessage, ContentBlock } from "../stores/types";

afterEach(cleanup);
const source = { kind: "code_mode" as const, cell_id: "cell-123", parent_call_id: "script-parent", runtime_call_id: "1" };

it("retains nested-call provenance across persisted transcript hydration and command projection", () => {
  const messages = hydrateMessages([{ id: "answer", role: "assistant", content: "", timestamp: 1,
    blocks: [{ type: "tool_call", record: { id: "nested", name: "run_command", args: { command: "echo result" }, status: "success", startedAt: 1, callSource: source } }],
  }]);
  const turn = projectMessagesToTurns(messages, false)[0];
  expect(turn.committedCells[0]).toMatchObject({ kind: "exec", callSource: source });
  render(<HistoryCellRenderer cell={turn.committedCells[0]} />);
  expect(screen.queryByText("工具组合")).toBeNull();
  expect(turn.committedCells[0]).toMatchObject({ callSource: { parent_call_id: "script-parent" } });
});

it("retains standalone model output without manufacturing a user transcript operation", () => {
  const code = 'const result = await tools.read_file({file_path:"a.py"});\ntext(result.content);';
  const messages = hydrateMessages([{ id: "answer", role: "assistant", content: "", timestamp: 1,
    blocks: [{ type: "tool_call", record: { id: "script-parent", name: "tool_exec", args: { code }, status: "success", displaySummary: "Script completed", summary: "Selected output", startedAt: 1 } }],
  }]);
  const turn = projectMessagesToTurns(messages, false)[0];
  expect(turn.committedCells).toEqual([]);
  expect(messages[0].blocks?.[0]).toMatchObject({ type: "tool_call", record: { summary: "Selected output", args: { code } } });
});

it("restores extension command provenance without labelling it as a code cell", () => {
  const extensionSource = { kind: "extension", parent_call_id: "extension-wrapper", cell_id: "" };
  const messages = hydrateMessages([{ id: "answer", role: "assistant", content: "", timestamp: 1,
    blocks: [{ type: "tool_call", record: { id: "nested", name: "run_command", args: { command: "echo result" },
      status: "success", startedAt: 1, call_source: extensionSource } }],
  }]);
  const turn = projectMessagesToTurns(messages, false)[0];
  render(<HistoryCellRenderer cell={turn.committedCells[0]} />);
  expect(screen.queryByText("扩展")).toBeNull();
  expect(turn.committedCells[0]).toMatchObject({ callSource: { parent_call_id: "extension-wrapper" } });
  expect(screen.queryByText("工具组合")).toBeNull();
});

it("shows real operations while retaining forwarded and computed model output only in the transcript data", () => {
  const messages = hydrateMessages([{ id: "answer", role: "assistant", content: "", timestamp: 1, blocks: [
    { type: "tool_call", record: { id: "nested", name: "read_file", args: { file_path: "a.py" }, status: "success",
      summary: "file bytes", startedAt: 1, callSource: source } },
    { type: "tool_call", record: { id: "script-parent", name: "tool_exec", args: { code: "not a visible action" }, status: "success", startedAt: 1,
      summary: JSON.stringify({cell_id:"cell-123",status:"completed",output:[JSON.stringify({content:"file bytes",is_error:false}),JSON.stringify({content:"file bytes",is_error:false,note:"Computed summary"})],output_tool_call_ids:["nested",""]}) } },
  ] }]);
  const turn = projectMessagesToTurns(messages, false)[0];
  expect(turn.committedCells.map(cell => cell.kind)).toEqual(["activity"]);
  expect(messages[0].blocks?.[1]).toMatchObject({ type: "tool_call", record: { summary: expect.stringContaining("Computed summary") } });
  render(<>{turn.committedCells.map(cell => <HistoryCellRenderer key={cell.id} cell={cell} />)}</>);
  expect(screen.queryByText("运行")).toBeNull();
  expect(screen.queryByText("输出")).toBeNull();
  expect(screen.queryByText(/Computed summary/)).toBeNull();
});

it("shows successful leaf evidence while retaining independent script failure only in canonical data", () => {
  const messages = hydrateMessages([{ id: "answer", role: "assistant", content: "", timestamp: 1, blocks: [
    { type: "tool_call", record: { id: "nested", name: "read_file", args: { file_path: "a.py" }, status: "success", summary: "file bytes", startedAt: 1, callSource: source } },
    { type: "tool_call", record: { id: "script-parent", name: "tool_exec", args: {}, status: "failed", startedAt: 1,
      summary: JSON.stringify({cell_id:"cell-123",status:"failed",output:[],error:"Computation failed"}) } },
  ] }]);
  const turn = projectMessagesToTurns(messages, false)[0];
  expect(turn.committedCells).toHaveLength(1);
  render(<>{turn.committedCells.map(cell => <HistoryCellRenderer key={cell.id} cell={cell} />)}</>);
  expect(screen.queryByRole("alert")).toBeNull();
  expect(screen.queryByText("代码执行失败")).toBeNull();
  for (const detail of screen.getAllByRole("button", { name: "展开活动详情" })) fireEvent.click(detail);
  expect(screen.getByText("file bytes")).toBeTruthy();
  expect(screen.queryByText("错误详情")).toBeNull();
  expect(screen.queryByText("Computation failed")).toBeNull();
  expect(messages[0].blocks?.[1]).toMatchObject({ type: "tool_call", record: { status: "failed", summary: expect.stringContaining("Computation failed") } });
});

it("retains a parse failure after hydration without a disclosure, stack trace, or unstarted write", () => {
  const code = 'await tools.write_file({file_path:"page.html",content:"<!doctype html>\n<html>content</html>"});';
  const error = "SyntaxError: Invalid or unexpected token\n    at eval (<anonymous>)\n    at <anonymous>:116:34";
  const receipt = JSON.stringify({ cell_id: "failed-parse", status: "failed", error, output: [], completed_tools: [] });
  const messages = hydrateMessages([{ id: "answer", role: "assistant", content: "", timestamp: 1,
    blocks: [{ type: "tool_call", record: { id: "parse-call", name: "tool_exec", args: { code }, status: "failed",
      outputPreview: receipt, durationMs: 55, startedAt: 1, finishedAt: 2 } }],
  }]);
  const cells = projectMessagesToTurns(messages, false)[0].committedCells;
  expect(cells).toEqual([]);
  render(<>{cells.map(cell => <HistoryCellRenderer key={cell.id} cell={cell} />)}</>);
  expect(screen.queryByRole("button", { name: "展开活动详情" })).toBeNull();
  expect(screen.queryByText("错误详情")).toBeNull();
  expect(screen.queryByText(/SyntaxError/)).toBeNull();
  expect(screen.queryByText("已编辑")).toBeNull();
  expect(screen.queryByText("工具执行失败")).toBeNull();
  expect(messages[0].blocks?.[0]).toMatchObject({ type: "tool_call", record: { name: "tool_exec", status: "failed",
    args: { code }, outputPreview: receipt, durationMs: 55 } });
});

it.each([["tool_exec", "tool_wait"], ["exec", "wait"]])(
  "keeps streaming %s and %s failures out of cached process cells while preserving real leaf errors", (execName, waitName) => {
  const error = "SyntaxError: Invalid or unexpected token\n    at eval (<anonymous>)\n    at <anonymous>:116:34";
  const receipt = JSON.stringify({ cell_id: "failed-parse", status: "failed", error, output: [] });
  let message: ChatMessage = { id: "live", role: "assistant", content: "", timestamp: 1, artifacts: [], isStreaming: true,
    blocks: [
      { type: "tool_call", record: { id: "real-read", name: "read_file", args: { file_path: "denied.txt" },
        status: "failed", summary: "Permission denied by actual read", startedAt: 1, callSource: source } },
      { type: "progress", id: "exec-progress", stage: "tool", toolName: execName, status: "running", message: "Running code" },
      { type: "progress", id: "wait-progress", stage: "tool", toolName: waitName, status: "running", message: "Waiting for code" },
      { type: "tool_call", record: { id: "parse-call", name: execName, args: { code: "await (" }, status: "running", startedAt: 2 } },
    ],
  };
  expect(projectMessagesToTurns([message], true)[0].committedCells.map(cell => cell.id)).toEqual(["real-read"]);
  for (const index of [1, 2, 3]) {
    const blocks = message.blocks!.slice();
    const before = blocks[index];
    blocks[index] = before.type === "progress"
      ? { ...before, status: "failed", errorMessage: error }
      : { ...before, record: { ...(before as Extract<ContentBlock, { type: "tool_call" }>).record,
        status: "failed", outputPreview: receipt } } as ContentBlock;
    const next = { ...message, blocks };
    if (before.type === "progress") recordStreamingProgressUpdate(message, next, index);
    else recordStreamingToolUpdate(message, next, index);
    const turn = projectMessagesToTurns([next], true)[0];
    expect(turn.committedCells.map(cell => cell.id)).toEqual(["real-read"]);
    message = next;
  }
  const replayed = hydrateMessages([JSON.parse(JSON.stringify({ ...message, isStreaming: false }))]);
  const cells = projectMessagesToTurns(replayed, false)[0].committedCells;
  expect(cells.map(cell => cell.id)).toEqual(["real-read"]);
  render(<>{cells.map(cell => <HistoryCellRenderer key={cell.id} cell={cell} />)}</>);
  for (const detail of screen.getAllByRole("button", { name: "展开活动详情" })) fireEvent.click(detail);
  expect(screen.getByText("Permission denied by actual read")).toBeTruthy();
  expect(screen.queryByText(/SyntaxError/)).toBeNull();
  expect(screen.queryByText("错误详情")).toBeNull();
  // Hydration drops non-persistent stage="tool" progress blocks via shouldProjectProgressBlock
  // while preserving the canonical failed code-mode record in blocks.
  const replayedParseCall = replayed[0].blocks?.find(
    block => block.type === "tool_call" && block.record.id === "parse-call",
  );
  expect(replayedParseCall).toMatchObject({ type: "tool_call", record: { status: "failed", outputPreview: receipt } });
});
