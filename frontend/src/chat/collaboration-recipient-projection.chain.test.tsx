/* @vitest-environment jsdom */
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import captured from "../../tests/fixtures/real-full-task-agent-messages.json";
import { projectMessagesToTurns } from "./chat-surface-state";
import { hydrateMessages, type BackendTranscriptMessage } from "./transcript-hydration";
import { ChatTurn } from "./components/ChatTurn";
import { CollaborationCell } from "./cells/CollaborationCell";
import type { ChatMessage } from "../stores/types";
import { useAppStore } from "../stores";
import { releaseConversationReadingState } from "./transcript-reading-state";

vi.hoisted(() => Object.defineProperty(globalThis, "matchMedia", { configurable: true,
  value: (query: string) => ({ matches: query.includes("prefers-reduced-motion"), addEventListener() {}, removeEventListener() {} }) }));
vi.mock("../protocol/ws-outbox", () => ({ sendClientCommand: vi.fn(() => true) }));
vi.mock("../overlays/ToastContainer", () => ({ pushToast: vi.fn() }));

beforeEach(() => {
  releaseConversationReadingState(captured.conversationId);
  useAppStore.setState({ conversationId: captured.conversationId, subagents: [], viewMode: "normal" });
});
afterEach(cleanup);

describe("real Source mailbox destination projection", () => {
  it.each(captured.children)("keeps $name's actual root message visible when its child process is opened", ({ message }) => {
    const messages = hydrateMessages([message as unknown as BackendTranscriptMessage]);
    const turn = projectMessagesToTurns(messages, false)[0];
    const { container } = render(<ChatTurn turn={turn} isTranscriptMode conversationId={captured.conversationId} />);
    expect(container.querySelector('.chat-turn-process')?.getAttribute('data-collapsed')).toBe('true');
    fireEvent.click(screen.getByRole("button", { name: "展开处理步骤" }));
    expect(screen.getByText("已向父代理发送消息")).toBeTruthy();
    expect(container.querySelector('.collaboration-cell[data-action="sent_message"]')?.textContent).toBe("已向父代理发送消息");
    expect(container.querySelector("textarea")).toBeNull();
    expect(container.querySelector(".mc-agent-avatar")).toBeNull();
  });

  it.each([
    ["/root", "parent", "已向父代理发送消息"],
    ["/root/review", "branch-id", "review"],
    ["/root/other_branch", "sibling-id", "other_branch"],
  ])("uses the actual resolved receiver for %s without turning another agent into the root mailbox", (target, recipientId, label) => {
    useAppStore.setState({ subagents: [
      { id: "branch-id", displayName: "review", agentPath: "/root/review", role: "subagent", status: "running" },
      { id: "sibling-id", displayName: "other_branch", agentPath: "/root/other_branch", role: "subagent", status: "running" },
    ] });
    const message: ChatMessage = { id: "receipt", role: "assistant", content: "", artifacts: [], timestamp: 1,
      blocks: [{ type: "tool_call", record: { id: "resolved", name: "send_message", args: { target, message: "Private coordination" },
        recipientId, status: "success", startedAt: 1, finishedAt: 2 } }] };
    const cell = projectMessagesToTurns([message], false)[0].committedCells[0];
    expect(cell).toMatchObject({ kind: "collaboration", entries: [{ agentId: recipientId }] });
    if (cell.kind !== "collaboration") throw new Error("Missing coordination record");
    const { container } = render(<CollaborationCell cell={cell} conversationId={captured.conversationId} isTranscriptMode />);
    expect(container.textContent).toBe(label);
    expect(container.textContent).not.toContain("Private coordination");
    expect(container.querySelectorAll(".mc-agent-avatar")).toHaveLength(recipientId === "parent" ? 0 : 1);
    if (recipientId !== "parent") {
      fireEvent.click(screen.getByRole("button", { name: `打开子智能体 ${label}` }));
      expect(useAppStore.getState().focusedSubagentId).toBe(recipientId);
    }
  });

  it.each(["send_message", "send_input", "followup_task", "interrupt_agent", "close_agent", "spawn_agent", "multi_agent_v1__spawn_agent"])(
    "keeps %s as a tool record until an actual success or start is known",
    (name) => {
      const args = name === "multi_agent_v1__spawn_agent" ? { message: "Actual request", fork_context: false }
        : name === "spawn_agent" ? { task_name: "review", message: "Actual request" }
        : { target: "/root/review", message: "Actual request" };
      for (const status of ["pending", "running", "failed"] as const) {
        const record = { id: `${name}-${status}`, name, args, status, startedAt: 1,
          ...(status === "failed" ? { outputPreview: "Actual rejection" } : {}) };
        const original: ChatMessage = { id: record.id, role: "assistant", content: "", artifacts: [], timestamp: 1,
          blocks: [{ type: "tool_call", record }] };
        const restored = hydrateMessages([{ id: record.id, role: "assistant", content: "", timestamp: 1,
          blocks: [{ type: "tool_call", record }] } as unknown as BackendTranscriptMessage]);
        for (const messages of [[original], restored]) {
          const cells = projectMessagesToTurns(messages, status !== "failed")[0].committedCells;
          expect(cells.some(cell => cell.kind === "collaboration")).toBe(false);
          expect(cells).toEqual([expect.objectContaining({ kind: "activity",
            toolCallRecords: [expect.objectContaining(record)] })]);
        }
      }
    },
  );

  it.each(["multi_agent_v1__spawn_agent", "spawn_agent"])("requires a real child start receipt for %s in live and restored history", name => {
    const record = { id: "start", name, args: { message: "Audit A" }, status: "success" as const, startedAt: 1, finishedAt: 3,
      delegations: [{ agent_id: "child-id", name: "Review", agent_path: "run/child-id", started_at: 2, accepted_at: 1, status: "running" }] };
    const original: ChatMessage = { id: "answer", role: "assistant", content: "", artifacts: [], timestamp: 1,
      blocks: [{ type: "tool_call", record }] };
    const restored = hydrateMessages([original as unknown as BackendTranscriptMessage]);
    for (const messages of [[original], restored]) {
      const [cell] = projectMessagesToTurns(messages, false)[0].committedCells;
      expect(cell).toMatchObject({ kind: "collaboration", action: "delegated",
        entries: [{ agentId: "child-id", agentLabel: "Review", agentStartedAt: 2 }] });
      if (cell.kind !== "collaboration") throw new Error("Missing start fact");
      const view = render(<CollaborationCell cell={cell} conversationId={captured.conversationId} />);
      expect(screen.getByText("开始工作")).toBeTruthy();
      view.unmount();
    }
    expect(record.name).toBe(name);
  });

  it.each(["multi_agent_v1__wait_agent", "wait_agent"])("hides successful %s receipts but keeps their errors visible", name => {
    const record = { id: "wait", name, args: { targets: ["child-id"] }, startedAt: 2, finishedAt: 3 };
    const original: ChatMessage = { id: "answer", role: "assistant", content: "", artifacts: [], timestamp: 1,
      blocks: [{ type: "tool_call", record: { ...record, status: "success" } },
        { type: "tool_call", record: { ...record, id: "failed", status: "failed", outputPreview: "Invalid timeout" } }] };
    const restored = hydrateMessages([original as unknown as BackendTranscriptMessage]);
    for (const messages of [[original], restored]) {
      expect(projectMessagesToTurns(messages, false)[0].committedCells).toEqual([expect.objectContaining({
        kind: "activity", toolCallRecords: [expect.objectContaining({ id: "failed", name, outputPreview: "Invalid timeout" })],
      })]);
    }
  });

  it("opens the V1 send_input receiver without leaking its internal id or message into the row", () => {
    useAppStore.setState({ subagents: [{ id: "child-id", displayName: "Review", role: "subagent", status: "done" }] });
    const record = { id: "input", name: "send_input", args: { target: "child-id", message: "Private follow-up" },
      recipientId: "child-id", status: "success" as const, startedAt: 1, finishedAt: 2 };
    const original: ChatMessage = { id: "answer", role: "assistant", content: "", artifacts: [], timestamp: 1,
      blocks: [{ type: "tool_call", record }] };
    const restored = hydrateMessages([original as unknown as BackendTranscriptMessage]);
    for (const messages of [[original], restored]) {
      const [cell] = projectMessagesToTurns(messages, false)[0].committedCells;
      expect(cell).toMatchObject({ kind: "collaboration", action: "sent_message", entries: [{ agentId: "child-id" }] });
      if (cell.kind !== "collaboration") throw new Error("Missing send_input receipt");
      const view = render(<CollaborationCell cell={cell} conversationId={captured.conversationId} />);
      expect(view.container.textContent).not.toMatch(/child-id|Private follow-up/);
      fireEvent.click(screen.getByRole("button", { name: "打开子智能体 Review" }));
      expect(useAppStore.getState().focusedSubagentId).toBe("child-id");
      view.unmount();
    }
  });

  it.each(["interrupt_agent", "close_agent"])("uses the resolved %s receiver in live and restored history", name => {
    useAppStore.setState({ subagents: [{ id: "child-id", displayName: "Review", agentPath: "/root/review", role: "subagent", status: "running" }] });
    const record = { id: "interrupt", name, args: { target: "/root/review" },
      recipientId: "child-id", status: "success" as const, startedAt: 1, finishedAt: 2 };
    const original: ChatMessage = { id: "answer", role: "assistant", content: "", artifacts: [], timestamp: 1,
      blocks: [{ type: "tool_call", record }] };
    const restored = hydrateMessages([{ id: "answer", role: "assistant", content: "", timestamp: 1,
      blocks: [{ type: "tool_call", record }] } as unknown as BackendTranscriptMessage]);
    for (const messages of [[original], restored]) {
      const cell = projectMessagesToTurns(messages, false)[0].committedCells[0];
      expect(cell).toMatchObject({ kind: "collaboration", action: "closed", entries: [{ agentId: "child-id" }] });
      if (cell.kind !== "collaboration") throw new Error("Missing interrupt fact");
      const view = render(<CollaborationCell cell={cell} conversationId={captured.conversationId} />);
      fireEvent.click(screen.getByRole("button", { name: "打开子智能体 Review" }));
      expect(useAppStore.getState().focusedSubagentId).toBe("child-id");
      view.unmount();
    }
  });
});
