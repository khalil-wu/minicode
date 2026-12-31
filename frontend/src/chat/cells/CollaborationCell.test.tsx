/* @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { Profiler } from "react";
import { CollaborationCell } from "./CollaborationCell";
import { TranscriptSearchContext } from "../TranscriptSearchContext";
import { useAppStore } from "../../stores";
import type { CollaborationCellState } from "./cell-types";

describe("CollaborationCell agent navigation", () => {
  beforeEach(() => useAppStore.setState({
    conversationId: "collaboration-owner",
    focusedSubagentId: null,
    rightStackTab: "tasks",
    subagents: [{ id: "worker-a", agentPath: "/root/a", teammateName: "Ada", role: "explore", status: "running", startedAt: 1, objective: "审阅布局" }],
  }));
  afterEach(cleanup);
  const cell: CollaborationCellState = {
    id: "delegation", kind: "collaboration", action: "delegated", status: "success",
    entries: [{ agentId: "worker-a", agentLabel: "布局任务", content: "检查页面布局" }],
    collapsed: false, createdAt: 1,
  };

  it("does not re-render an identity row when a different worker reports progress", () => {
    useAppStore.setState((state) => ({ subagents: [...state.subagents,
      { id: "worker-b", teammateName: "Lin", role: "explore", status: "running" }],
    }));
    const commits = vi.fn();
    render(<Profiler id="identity-row" onRender={commits}><CollaborationCell cell={cell} conversationId="collaboration-owner" /></Profiler>);
    const initial = commits.mock.calls.length;
    act(() => useAppStore.setState((state) => ({ subagents: state.subagents.map((agent) => agent.id === "worker-b"
      ? { ...agent, currentActivity: "新的进度" } : agent) })));
    expect(commits.mock.calls.length).toBe(initial);
    act(() => useAppStore.setState((state) => ({ subagents: state.subagents.map((agent) => agent.id === "worker-a"
      ? { ...agent, teammateName: "Ada updated" } : agent) })));
    expect(screen.getByRole("button", { name: "打开子智能体 Ada updated" })).toBeTruthy();
  });

  it("keeps the dispatch identity while a saved ordinary worker snapshot arrives", () => {
    useAppStore.setState({ subagents: [] });
    const receipt = { ...cell, entries: [{ agentId: "ordinary", agentLabel: "parser_review", agentIdentity: "/root/parser_review", agentStatus: "running" as const }] };
    const { container } = render(<CollaborationCell cell={receipt} conversationId="collaboration-owner" />);
    const avatar = container.querySelector(".mc-agent-avatar")!;
    const identity = avatar.getAttribute("data-identity-index");
    expect(identity).not.toBeNull();
    expect(screen.getByRole("button", { name: "打开子智能体 Parser review" })).toBeTruthy();
    act(() => useAppStore.setState({ subagents: [{ id: "ordinary", agentPath: "/root/parser_review", displayName: "parser_review",
      sourceSpawnVersion: "v2", role: "explore", status: "running", objective: "Mutable explanation" }] }));
    expect(screen.getByRole("button", { name: "打开子智能体 Parser review" })).toBeTruthy();
    expect(avatar.getAttribute("data-identity-index")).toEqual(identity);
    fireEvent.click(screen.getByRole("button", { name: "打开子智能体 Parser review" }));
    expect(useAppStore.getState().focusedSubagentId).toBe("ordinary");
  });

  it("keeps delegation success separate from the child's live status and opens that child", () => {
    render(<CollaborationCell cell={cell} conversationId="collaboration-owner" />);
    expect(screen.getByText("开始工作")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /子任务详情/ })).toBeNull();
    const name = screen.getByRole("button", { name: "打开子智能体 Ada" });
    expect(name.textContent).toBe("Ada");
    expect(name.closest(".collaboration-delegated-row")?.textContent).toBe("Ada开始工作");
    fireEvent.click(name);
    expect(useAppStore.getState().focusedSubagentId).toBe("worker-a");
    expect(useAppStore.getState().rightStackTab).toBe("subagents");
    expect(useAppStore.getState().rightPanelOpen).toBe(true);
    expect(useAppStore.getState().rightStackTab).toBe("subagents");
  });

  it("keeps only the real name clickable without an instruction disclosure", () => {
    const { container } = render(<CollaborationCell cell={{ ...cell, collapsed: true }} conversationId="collaboration-owner" />);
    expect(screen.queryByText("检查页面布局")).toBeNull();
    expect(screen.queryByText("委派指令")).toBeNull();
    expect(container.querySelector("details")).toBeNull();
    expect(container.querySelector(".collaboration-cell-details")).toBeNull();
    expect(container.querySelector(".mc-agent-avatar-status")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "打开子智能体 Ada" }));
    expect(useAppStore.getState().focusedSubagentId).toBe("worker-a");
  });

  it("opens work records on Enter keydown and Space keyup only from the real name", () => {
    useAppStore.setState({ rightPanelOpen: false });
    render(<CollaborationCell cell={cell} conversationId="collaboration-owner" />);
    const name = screen.getByRole("button", { name: "打开子智能体 Ada" });
    const row = name.closest(".collaboration-delegated-row")!;
    const suffix = row.querySelector(".collaboration-delegated-start")!;
    const avatar = row.querySelector(".mc-agent-avatar")!;
    expect(name.tagName).toBe("SPAN");
    expect(name.textContent).toBe("Ada");
    expect(name.tabIndex).toBe(0);
    expect(suffix.parentElement).toBe(name.parentElement);
    act(() => name.focus());
    expect(document.activeElement).toBe(name);

    for (const target of [suffix, avatar]) {
      fireEvent.click(target);
      fireEvent.keyDown(target, { key: "Enter" });
      fireEvent.keyUp(target, { key: "Enter" });
      fireEvent.keyDown(target, { key: " " });
      fireEvent.keyUp(target, { key: " " });
      expect(useAppStore.getState().focusedSubagentId).toBeNull();
      expect(useAppStore.getState().rightStackTab).toBe("tasks");
      expect(useAppStore.getState().rightPanelOpen).toBe(false);
    }

    expect(fireEvent.keyDown(name, { key: "Enter" })).toBe(false);
    expect(useAppStore.getState().focusedSubagentId).toBe("worker-a");
    expect(useAppStore.getState().rightStackTab).toBe("subagents");
    expect(useAppStore.getState().rightPanelOpen).toBe(true);
    act(() => useAppStore.setState({ focusedSubagentId: null, rightStackTab: "tasks", rightPanelOpen: false }));
    fireEvent.keyUp(name, { key: "Enter" });
    expect(useAppStore.getState().focusedSubagentId).toBeNull();
    expect(fireEvent.keyDown(name, { key: " " })).toBe(false);
    expect(useAppStore.getState().focusedSubagentId).toBeNull();
    expect(useAppStore.getState().rightStackTab).toBe("tasks");
    expect(useAppStore.getState().rightPanelOpen).toBe(false);
    expect(fireEvent.keyUp(name, { key: " " })).toBe(false);
    expect(useAppStore.getState().focusedSubagentId).toBe("worker-a");
    expect(useAppStore.getState().rightStackTab).toBe("subagents");
    expect(useAppStore.getState().rightPanelOpen).toBe(true);
  });

  it("resolves a named message recipient to the same child", () => {
    render(<CollaborationCell cell={{ ...cell, action: "sent_message", entries: [{ agentId: "Ada", agentLabel: "Ada", content: "检查深色主题" }] }} conversationId="collaboration-owner" />);
    fireEvent.click(screen.getByRole("button", { name: "打开子智能体 Ada" }));
    expect(useAppStore.getState().focusedSubagentId).toBe("worker-a");
    expect(screen.queryByText("已发送消息 · 1 个子任务")).toBeNull();
    expect(screen.queryByText("检查深色主题")).toBeNull();
    expect(screen.getByRole("button", { name: "打开子智能体 Ada" }).textContent).toBe("Ada");
  });

  it.each(["sent_message", "closed"] as const)("keeps %s as one identity row without exposing follow-up instructions or duplicate summaries", (action) => {
    const instructions = "CLI已实现，使用临时文件继续测试，并确认所有金额边界。".repeat(8);
    const { container } = render(<CollaborationCell cell={{ ...cell, action, collapsed: false,
      entries: [{ agentId: "worker-a", agentLabel: "Ada", content: instructions }],
    }} conversationId="collaboration-owner" />);
    expect(container.querySelectorAll(".collaboration-delegated-row")).toHaveLength(1);
    expect(screen.getByRole("button", { name: "打开子智能体 Ada" }).textContent).toBe("Ada");
    expect(container.querySelector(".collaboration-cell-details")).toBeNull();
    expect(container.querySelector(".collaboration-cell-summary")).toBeNull();
    expect(container.textContent).not.toContain(instructions);
    expect(container.querySelector("details")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "打开子智能体 Ada" }));
    expect(useAppStore.getState().focusedSubagentId).toBe("worker-a");
    expect(useAppStore.getState().rightStackTab).toBe("subagents");
  });

  it("retains a real send failure while keeping the worker instructions out of the parent", () => {
    const { container } = render(<CollaborationCell cell={{ ...cell, action: "sent_message", status: "failed", error: "消息发送失败，请重新连接",
      entries: [{ agentId: "worker-a", agentLabel: "Ada", content: "Secret worker instructions" }],
    }} conversationId="collaboration-owner" />);
    expect(container.querySelector("details")?.open).toBe(false);
    fireEvent.click(screen.getByText("发送消息"));
    expect(screen.getByRole("alert").textContent).toBe("消息发送失败，请重新连接");
    expect(screen.queryByRole("status")).toBeNull();
    expect(container.textContent).not.toContain("Secret worker instructions");
    expect(screen.getByRole("button", { name: "打开子智能体 Ada" })).toBeTruthy();
  });

  it("does not invent a clickable child from a prompt or an unknown id", () => {
    render(<CollaborationCell cell={{ ...cell, entries: [{ agentId: "missing", agentLabel: "尚未返回任务身份" }] }} conversationId="collaboration-owner" />);
    expect(screen.queryByRole("button", { name: /打开子智能体/ })).toBeNull();
    expect(screen.queryByText("尚未返回任务身份")).toBeNull();
    expect(screen.queryByText(/子任务 \d/)).toBeNull();
  });

  it("never includes long delegated instructions when a real failure needs attention", () => {
    const instructions = "核对页面布局、代码编辑器与预览，再检查字体、间距和操作入口。".repeat(20);
    const { container } = render(<CollaborationCell cell={{ ...cell, status: "failed", collapsed: true,
      error: "子任务启动失败", entries: [{ agentId: "worker-a", agentLabel: "布局任务", content: instructions }],
    }} conversationId="collaboration-owner" />);
    expect(container.querySelector("details")?.open).toBe(false);
    fireEvent.click(screen.getByText("启动子智能体"));
    expect(screen.getByRole("alert").textContent).toBe("子任务启动失败");
    expect(screen.queryByText("委派失败")).toBeNull();
    expect(screen.queryByText("开始工作")).toBeNull();
    expect(container.querySelector("details")?.open).toBe(true);
    expect(container.textContent).not.toContain(instructions);
    expect(screen.queryByText("委派指令")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "打开子智能体 Ada" }));
    expect(useAppStore.getState().focusedSubagentId).toBe("worker-a");
  });

  it.each(["running", "success"] as const)("does not turn a %s request without an agent id into a named or clickable agent", (status) => {
    const { container } = render(<CollaborationCell cell={{ ...cell, status, collapsed: false,
      entries: [{ agentId: "", agentLabel: "parser", content: "Implement parser.py and then test it" }],
    }} conversationId="collaboration-owner" />);
    expect(screen.queryByRole("status")).toBeNull();
    expect(screen.queryByRole("button")).toBeNull();
    expect(container.querySelector(".mc-agent-avatar")).toBeNull();
    expect(screen.queryByText("parser")).toBeNull();
    expect(container.textContent).not.toContain("Implement parser.py");
    expect(useAppStore.getState().focusedSubagentId).toBeNull();
  });

  it("pairs each real parallel start with its own glyph and name without exposing prompts", () => {
    useAppStore.setState((state) => ({ subagents: [...state.subagents,
      { id: "worker-b", agentPath: "/root/b", teammateName: "Lin", role: "subagent", status: "running", startedAt: 2, objective: "实现解析器" }],
    }));
    const { container } = render(<CollaborationCell cell={{ ...cell, entries: [
      ...cell.entries, { agentId: "worker-b", agentLabel: "解析器任务", content: "Implement all parser details" },
      { agentId: "worker-a", agentLabel: "布局任务", content: "Repeated command receipt" },
    ] }} conversationId="collaboration-owner" />);
    const rows = container.querySelectorAll(".collaboration-delegated-row");
    expect(rows).toHaveLength(2);
    expect(rows[0].textContent).toBe("Ada开始工作");
    expect(rows[1].textContent).toBe("Lin开始工作");
    for (const row of rows) expect(row.querySelectorAll(".mc-agent-avatar")).toHaveLength(1);
    expect(screen.getAllByText("开始工作")).toHaveLength(2);
    expect(screen.queryByText("Implement all parser details")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "打开子智能体 Lin" }));
    expect(useAppStore.getState().focusedSubagentId).toBe("worker-b");
  });

  it("keeps another conversation's real worker visible without opening it in the active conversation", () => {
    useAppStore.setState({ conversationAgentStates: { archived: { subagents: [{ id: "worker-a", agentPath: "/root/a", teammateName: "Ada", role: "explore", status: "done", startedAt: 1 }], todos: [], agentProgress: [], plan: null } } });
    render(<CollaborationCell cell={cell} conversationId="archived" />);
    expect(screen.getByText("Ada")).toBeTruthy();
    expect(screen.getByText("开始工作")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /打开子智能体/ })).toBeNull();
    expect(useAppStore.getState().focusedSubagentId).toBeNull();
  });

  it("preserves a successful start milestone and the same identity after the child completes", () => {
    const view = render(<CollaborationCell cell={cell} conversationId="collaboration-owner" />);
    const avatar = view.container.querySelector(".mc-agent-avatar")!;
    const identity = avatar.getAttribute("data-identity-index");
    const artwork = view.container.querySelector(".mc-agent-avatar-art")!.getAttribute("src");
    expect(identity).not.toBeNull();
    expect(artwork).toBeTruthy();
    act(() => useAppStore.setState((state) => ({ subagents: state.subagents.map((agent) => ({ ...agent, status: "done" as const })) })));
    view.rerender(<CollaborationCell cell={cell} conversationId="collaboration-owner" />);
    const name = screen.getByRole("button", { name: "打开子智能体 Ada" });
    expect(name.textContent).toBe("Ada");
    expect(name.closest(".collaboration-delegated-row")?.textContent).toBe("Ada开始工作");
    expect(avatar.getAttribute("data-identity-index")).toBe(identity);
    expect(view.container.querySelector(".mc-agent-avatar-art")!.getAttribute("src")).toBe(artwork);
    fireEvent.click(screen.getByRole("button", { name: "打开子智能体 Ada" }));
    expect(useAppStore.getState().focusedSubagentId).toBe("worker-a");
  });

  it("keeps a long real name and the unspaced start suffix in separate text slots", () => {
    const name = "Editor question defaults ".repeat(20).trim();
    useAppStore.setState((state) => ({ subagents: state.subagents.map((agent) => ({ ...agent, teammateName: name })) }));
    const { container } = render(<CollaborationCell cell={cell} conversationId="collaboration-owner" />);
    const nameButton = screen.getByRole("button", { name: `打开子智能体 ${name}` });
    const row = nameButton.closest(".collaboration-delegated-row")!;
    expect(nameButton.textContent).toBe(name);
    expect(row.textContent).toBe(`${name}开始工作`);
    expect(container.querySelector(".collaboration-delegated-label > .collaboration-delegated-name")?.textContent).toBe(name);
    expect(container.querySelector(".collaboration-delegated-label > .collaboration-delegated-start")?.textContent).toBe("开始工作");
    expect(row.getAttribute("data-started")).toBe("true");
  });

  it("does not call a real queued identity started before the worker begins", () => {
    useAppStore.setState((state) => ({ subagents: state.subagents.map((agent) => ({ ...agent, status: "pending" as const, startedAt: 0 })) }));
    render(<CollaborationCell cell={cell} conversationId="collaboration-owner" />);
    expect(screen.getByRole("button", { name: "打开子智能体 Ada" }).textContent).toBe("Ada");
    expect(screen.queryByText("开始工作")).toBeNull();
  });

  it("keeps an actual start receipt after that child is queued for another turn", () => {
    useAppStore.setState((state) => ({ subagents: state.subagents.map((agent) => ({ ...agent, status: "pending" as const, startedAt: 0 })) }));
    render(<CollaborationCell cell={{ ...cell, entries: [{ ...cell.entries[0], agentStartedAt: 100 }] }} conversationId="collaboration-owner" />);
    const name = screen.getByRole("button", { name: "打开子智能体 Ada" });
    expect(name.textContent).toBe("Ada");
    expect(name.closest(".collaboration-delegated-row")?.textContent).toBe("Ada开始工作");
  });

  it("does not turn owned resources or a preflight failure into a started worker", () => {
    useAppStore.setState((state) => ({ subagents: state.subagents.map((agent) => ({ ...agent, status: "error" as const, startedAt: 0 })) }));
    render(<CollaborationCell cell={{ ...cell, entries: [{ ...cell.entries[0], agentStartedAt: 0, agentStatus: "error" }] }} conversationId="collaboration-owner" />);
    expect(screen.getByRole("button", { name: "打开子智能体 Ada" }).textContent).toBe("Ada");
    expect(screen.queryByText("开始工作")).toBeNull();
  });

  it("retains the real execution start even when the child later fails", () => {
    render(<CollaborationCell cell={{ ...cell, status: "failed", entries: [{ ...cell.entries[0], agentStartedAt: 100, agentStatus: "error" }] }} conversationId="collaboration-owner" />);
    const name = screen.getByRole("button", { name: "打开子智能体 Ada" });
    expect(name.textContent).toBe("Ada");
    expect(name.closest(".collaboration-delegated-row")?.textContent).toBe("Ada开始工作");
  });

  it("projects a child's actual parent message as a work record without inventing a parent avatar", () => {
    const { container } = render(<CollaborationCell cell={{ ...cell, action: "sent_message", entries: [{ agentId: "parent", agentLabel: "parent", content: "Actual coordination content" }] }} conversationId="collaboration-owner" isTranscriptMode />);
    expect(screen.getByText("已向父代理发送消息")).toBeTruthy();
    expect(screen.queryByRole("button")).toBeNull();
    expect(container.querySelector(".mc-agent-avatar")).toBeNull();
    expect(container.textContent).not.toContain("Actual coordination content");
  });

  it("does not create the child-only parent message row in the main conversation", () => {
    render(<CollaborationCell cell={{ ...cell, action: "sent_message", entries: [{ agentId: "parent", agentLabel: "parent" }] }} conversationId="collaboration-owner" />);
    expect(screen.queryByText("已向父代理发送消息")).toBeNull();
  });

  it.each(["running", "failed", "partial", "cancelled"] as const)("never converts a %s delegation into a successful start", (status) => {
    render(<CollaborationCell cell={{ ...cell, status }} conversationId="collaboration-owner" />);
    expect(screen.getByRole("button", { name: "打开子智能体 Ada" }).textContent).toBe("Ada");
    expect(screen.queryByText("开始工作")).toBeNull();
  });

  it("opens the actual saved child identity from a successful historical start", () => {
    useAppStore.setState({ subagents: [] });
    render(<CollaborationCell cell={{ ...cell, entries: [{ agentId: "worker-a", agentLabel: "Editor question defaults",
      agentIdentity: "/root/editor_question_defaults", agentStatus: "done" }] }} conversationId="collaboration-owner" />);
    expect(screen.queryByText("开始工作")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "打开子智能体 Editor question defaults" }));
    expect(useAppStore.getState().focusedSubagentId).toBe("worker-a");
    expect(useAppStore.getState().subagents[0]).toMatchObject({ id: "worker-a", agentPath: "/root/editor_question_defaults", status: "done" });
  });

  it.each(["running", "done", "error"] as const)("does not invent a start from an untimed %s worker state", (status) => {
    useAppStore.setState((state) => ({ subagents: state.subagents.map((agent) => ({ ...agent, status, startedAt: undefined })) }));
    render(<CollaborationCell cell={cell} conversationId="collaboration-owner" />);
    expect(screen.getByRole("button", { name: "打开子智能体 Ada" }).textContent).toBe("Ada");
  });

  it.each(["failed", "partial", "cancelled"] as const)("keeps a %s parent-message attempt neutral with its real error in details", (status) => {
    const { container } = render(<CollaborationCell cell={{ ...cell, action: "sent_message", status,
      error: "Original mailbox error", entries: [{ agentId: "parent", agentLabel: "parent" }],
    }} conversationId="collaboration-owner" isTranscriptMode />);
    expect(screen.getByText("向父代理发送消息")).toBeTruthy();
    expect(screen.queryByText("已向父代理发送消息")).toBeNull();
    expect(container.querySelector("summary")?.textContent).toBe("发送消息");
    fireEvent.click(screen.getByText("发送消息"));
    expect(screen.getByRole("alert").textContent).toBe("Original mailbox error");
  });

  it("renders a real completion as a quiet identity, name and status row", () => {
    const { container } = render(<CollaborationCell cell={{ ...cell, action: "completed", collapsed: true,
      entries: [{ agentId: "worker-a", agentLabel: "Ada", agentIdentity: "/root/a" }],
    }} conversationId="collaboration-owner" />);
    expect(screen.getByText("Ada 已完成")).toBeTruthy();
    expect(screen.getByRole("button", { name: "打开子智能体 Ada" }).textContent).toBe("Ada 已完成");
    expect(container.querySelector(".mc-agent-avatar-status")).toBeNull();
    expect(screen.queryByText("查看运行详情")).toBeNull();
    expect(screen.queryByText("委派指令")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "打开子智能体 Ada" }));
    expect(useAppStore.getState().focusedSubagentId).toBe("worker-a");
    expect(useAppStore.getState().rightStackTab).toBe("subagents");
    expect(useAppStore.getState().rightPanelOpen).toBe(true);
  });

  it("does not call a cancelled child completed or invent navigation for a missing child", () => {
    render(<CollaborationCell cell={{ ...cell, action: "completed", status: "cancelled",
      entries: [{ agentId: "retired", agentLabel: "Verify prediction", agentIdentity: "/root/verify_prediction" }],
    }} conversationId="collaboration-owner" />);
    expect(screen.getByText("Verify prediction 已停止")).toBeTruthy();
    expect(screen.queryByText("已完成")).toBeNull();
    expect(screen.queryByRole("button", { name: /打开子智能体/ })).toBeNull();
  });

  it.each([
    ["success", "已完成"], ["failed", "未成功"], ["partial", "部分完成"], ["cancelled", "已停止"],
  ] as const)("keeps the real %s status and original long name in one summary", (status, suffix) => {
    const name = "Subagent surface alignment ".repeat(16).trim();
    useAppStore.setState((state) => ({ subagents: state.subagents.map((agent) => ({ ...agent, teammateName: name })) }));
    const { container } = render(<CollaborationCell cell={{ ...cell, action: "completed", status }} conversationId="collaboration-owner" />);
    expect(screen.getByRole("button", { name: `打开子智能体 ${name}` }).textContent).toBe(`${name} ${suffix}`);
    expect(container.querySelector(".collaboration-completion-label")?.textContent).toBe(`${name} ${suffix}`);
    expect(container.querySelector(".mc-agent-avatar-status")).toBeNull();
    expect(screen.queryByText("开始工作")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: `打开子智能体 ${name}` }));
    expect(useAppStore.getState().focusedSubagentId).toBe("worker-a");
  });

  it("aligns the started subagent row CSS and avatar strip with Codex oHw9 -> AQ20 -> q5qu", () => {
    const { container } = render(<CollaborationCell cell={cell} conversationId="collaboration-owner" />);
    const avatarStrip = container.querySelector(".collaboration-delegated-avatar");
    expect(avatarStrip).toBeTruthy();
    expect(avatarStrip?.querySelector(".mc-agent-avatar")).toBeTruthy();

    const css = fs.readFileSync(path.join(process.cwd(), "src/chat/cells/CollaborationCell.css"), "utf8");
    expect(css).toContain("padding-block: 0");
    expect(css).toContain("height: 20px");
    expect(css).toContain("--agent-avatar-size: 16px");
    expect(css).toContain("gap: 6px");
    expect(css).toContain("overflow-wrap: break-word");
    expect(css).toContain("display: inline");
    expect(css).toContain("transition: none");
    expect(css).toContain("border-radius: calc(0.25rem * 1.25)");
    expect(css).toContain("outline: 2px solid var(--focus-ring)");
    expect(css).toContain("outline-offset: 0");
  });

  it("temporarily opens error details during transcript search without overwriting manual disclosure preference", () => {
    const failedCell: CollaborationCellState = {
      ...cell,
      action: "delegated",
      status: "failed",
      error: "启动失败详细信息",
    };

    const view = render(
      <TranscriptSearchContext.Provider value={false}>
        <CollaborationCell cell={failedCell} conversationId="collaboration-owner" />
      </TranscriptSearchContext.Provider>,
    );
    const details = () => view.container.querySelector("details") as HTMLDetailsElement;
    expect(details().open).toBe(false);

    // Entering search reveals the error details automatically.
    view.rerender(
      <TranscriptSearchContext.Provider value={true}>
        <CollaborationCell cell={failedCell} conversationId="collaboration-owner" />
      </TranscriptSearchContext.Provider>,
    );
    expect(details().open).toBe(true);

    // Manual collapse during search works for that search session without losing pre-search preference.
    fireEvent.click(screen.getByText("启动子智能体"));
    expect(details().open).toBe(false);

    // Exiting search restores pre-search collapsed state.
    view.rerender(
      <TranscriptSearchContext.Provider value={false}>
        <CollaborationCell cell={failedCell} conversationId="collaboration-owner" />
      </TranscriptSearchContext.Provider>,
    );
    expect(details().open).toBe(false);

    // Re-entering search opens again, and non-search manual toggle stays durable after search ends.
    fireEvent.click(screen.getByText("启动子智能体"));
    expect(details().open).toBe(true);
    view.rerender(
      <TranscriptSearchContext.Provider value={true}>
        <CollaborationCell cell={failedCell} conversationId="collaboration-owner" />
      </TranscriptSearchContext.Provider>,
    );
    expect(details().open).toBe(true);
    view.rerender(
      <TranscriptSearchContext.Provider value={false}>
        <CollaborationCell cell={failedCell} conversationId="collaboration-owner" />
      </TranscriptSearchContext.Provider>,
    );
    expect(details().open).toBe(true);
  });
  it("renders Codex multiAgentAction headers, row states and interrupted/unknown-wait states", () => {
    const waited: CollaborationCellState = { id: "wait", kind: "collaboration", action: "waited", status: "success",
      codexAction: "wait", codexStatus: "completed", collapsed: false, createdAt: 1,
      entries: [{ agentId: "worker-a", agentLabel: "Ada", agentCodexState: "running" }] };
    const view = render(<CollaborationCell cell={waited} conversationId="collaboration-owner" />);
    expect(screen.getByTestId("multi-agent-action-header").textContent).toBe("已等待1 个智能体");
    expect(view.container.querySelector(".collaboration-delegated-row")?.textContent).toBe("已等待 Ada (正在运行)");

    const resumed: CollaborationCellState = { ...waited, id: "resume", action: "resumed", codexAction: "resumeAgent",
      entries: [{ agentId: "worker-a", agentLabel: "Ada", agentCodexState: "completed" }] };
    view.rerender(<CollaborationCell cell={resumed} conversationId="collaboration-owner" />);
    expect(screen.getByTestId("multi-agent-action-header").textContent).toBe("已恢复1 个智能体");
    expect(view.container.querySelector(".collaboration-delegated-row")?.textContent).toBe("已恢复 Ada");

    const listed: CollaborationCellState = { ...waited, id: "list", action: "listed", codexAction: "listAgents",
      entries: [
        { agentId: "worker-a", agentLabel: "Ada", agentCodexState: "errored", agentCodexStateMessage: "boom" },
        { agentId: "worker-b", agentLabel: "Lin", agentCodexState: "interrupted" },
      ] };
    view.rerender(<CollaborationCell cell={listed} conversationId="collaboration-owner" />);
    expect(screen.getByTestId("multi-agent-action-header").textContent).toBe("挂牌2 个智能体");
    const rows = [...view.container.querySelectorAll(".collaboration-delegated-row")].map((row) => row.textContent);
    expect(rows).toEqual(["挂牌 Ada (出错: boom)", "挂牌 Lin (已中断)"]);

    const interrupted: CollaborationCellState = { ...waited, id: "wait-interrupted", status: "cancelled", codexStatus: "interrupted" };
    view.rerender(<CollaborationCell cell={interrupted} conversationId="collaboration-owner" />);
    expect(screen.getByTestId("multi-agent-action-header").textContent).toBe("已中断1 个智能体");

    const unknown: CollaborationCellState = { ...waited, id: "wait-unknown", status: "failed", codexStatus: "failed", entries: [], error: "Wait for agents" };
    view.rerender(<CollaborationCell cell={unknown} conversationId="collaboration-owner" />);
    expect(screen.getByTestId("multi-agent-action-header").textContent).toBe("等待未成功");
    expect(view.container.querySelector("details summary")?.textContent).toBe("等待未成功");
    fireEvent.click(screen.getByText("等待未成功", { selector: "summary" }));
    expect(screen.getByRole("alert").textContent).toBe("Wait for agents");
  });

});
