/* @vitest-environment jsdom */
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { LanguageProvider } from "../i18n";
import { ExecCell } from "./cells/ExecCell";
import { HistoryCellRenderer } from "./components/ChatTurn";
import { AgentTimeline } from "../agent-loop/components/AgentTimeline";
import type { ExecCellState } from "./cells/cell-types";
import { hydrateMessages } from "./transcript-hydration";
import { projectMessagesToTurns } from "./chat-surface-state";
afterEach(cleanup);

it("changes command UI language without changing the real log or the reader's open detail", () => {
  const cell: ExecCellState = { kind: "exec", id: "original-command", command: "print(真实文件名)", status: "failed", exitCode: 7,
    stdoutPreview: ["真实程序输出 output_bytes: actual bytes"], stderrPreview: ["实际原始报错"], collapsed: true, createdAt: 1 };
  const view = render(<LanguageProvider locale="zh-CN"><ExecCell cell={cell} /></LanguageProvider>);
  fireEvent.click(screen.getByRole("button", { name: /^展开命令详情/ }));
  view.rerender(<LanguageProvider locale="en-US"><ExecCell cell={cell} /></LanguageProvider>);
  expect(screen.getByRole("region", { name: "Command output" })).toBeTruthy();
  expect(screen.getByRole("button", { name: /^Collapse command details/ }).getAttribute("aria-expanded")).toBe("true");
  expect(view.container.querySelector(".exec-cell-output-stdout")?.textContent).toBe("真实程序输出 output_bytes: actual bytes");
  expect(view.container.querySelector(".exec-cell-output-stderr")?.textContent).toBe("实际原始报错");
  expect(view.container.textContent).not.toContain("Failed");
  expect(screen.getByText("Exit code 7")).toBeTruthy();
  expect(screen.getByRole("button", { name: "Copy command" })).toBeTruthy();
  expect(screen.getByRole("button", { name: "Copy command output" })).toBeTruthy();
});

it("retains a real VM error across a language change without creating a transcript disclosure", () => {
  const error = "Error: 原始内容\n    at actual.js:7:2";
  const messages = hydrateMessages([{ id: "answer", role: "assistant", content: "", timestamp: 1,
    tool_calls: [{ id: "vm-failure", name: "tool_exec", args: { code: "throw new Error('原始内容');" }, status: "failed",
      summary: JSON.stringify({ cell_id: "actual-vm", status: "failed", error }), started_at: 1, finished_at: 2 }] }]);
  const cells = projectMessagesToTurns(messages, false)[0].committedCells;
  expect(cells).toEqual([]);
  const content = <>{cells.map(cell => <HistoryCellRenderer key={cell.id} cell={cell} />)}</>;
  const view = render(<LanguageProvider locale="en-US">{content}</LanguageProvider>);
  expect(screen.queryByRole("button", { name: "Expand activity details" })).toBeNull();
  expect(view.container.textContent).not.toContain(error);
  view.rerender(<LanguageProvider locale="zh-CN">{content}</LanguageProvider>);
  expect(screen.queryByText("错误详情")).toBeNull();
  expect(screen.queryByRole("button", { name: "展开活动详情" })).toBeNull();
  expect(messages[0].blocks?.[0]).toMatchObject({ type: "tool_call", record: {
    name: "tool_exec", status: "failed", summary: JSON.stringify({ cell_id: "actual-vm", status: "failed", error }),
  } });
});

it("updates the combined activity caption in place and retains its manually expanded records", () => {
  const cells = [{ kind: "activity" as const, id: "read", activityKind: "fileRead" as const, title: "backend title", status: "done" as const, collapsed: true, startedAt: 1, segment: 1 },
    { kind: "exec" as const, id: "exec", command: "真实命令", status: "success" as const, stdoutPreview: [], stderrPreview: [], collapsed: true, createdAt: 2, segment: 1 }];
  const timeline = <AgentTimeline cells={cells} renderCell={({ cell, key }) => <div key={key}>{cell.id}</div>} />;
  const view = render(<LanguageProvider locale="zh-CN">{timeline}</LanguageProvider>);
  fireEvent.click(screen.getByRole("button", { name: "已读取文件运行了命令" }));
  view.rerender(<LanguageProvider locale="en-US">{timeline}</LanguageProvider>);
  expect(screen.getByRole("button", { name: "Read files, ran a command" }).getAttribute("aria-expanded")).toBe("true");
  expect(screen.getByText("read")).toBeTruthy();
  expect(screen.getByText("exec")).toBeTruthy();
});
