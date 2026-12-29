/* @vitest-environment jsdom */

import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => {
  const sendClientCommand = vi.fn(() => true);
  const sendPromptResponseCommand = vi.fn(async (command: { type?: string }) => {
    sendClientCommand(command);
    return {
      type: "command.result" as const,
      command: command.type || "approval",
      level: "success",
      message: "",
      data: {},
    };
  });
  return {
    sendClientCommand,
    sendPromptResponseCommand,
    sendClientCommandAwaitResult: vi.fn(async (command: unknown, expectedCommand: string) => {
      sendClientCommand(command);
      return {
        type: "command.result",
        command: expectedCommand,
        level: "success",
        message: "",
        data: {},
      };
    }),
  };
});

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

vi.mock("../protocol/ws-outbox", () => ({
  sendClientCommand: mocks.sendClientCommand,
  sendClientCommandAwaitResult: mocks.sendClientCommandAwaitResult,
  sendPromptResponseCommand: mocks.sendPromptResponseCommand,
  commandResultSucceeded: (event: { level: string }) => !["error", "failed"].includes(event.level),
}));

import { InlineAgentPrompt } from "./InlineAgentPrompt";
import { LanguageProvider } from "../i18n";
import { handleControlEvent } from "./control-events";
import { normalizeInboundServerEvent } from "../protocol/server-event-validation";
import { useAppStore } from "../stores";
import { loadPromptDrafts } from "../stores/prompt-drafts";

describe("InlineAgentPrompt control protocol responses", () => {
  it("renders the upstream structured schema and submits typed content while preserving its draft across remount", async () => {
    useAppStore.getState().setAskUser({ requestId: "structured", conversationId: "conv-inline", question: "Profile",
      inputSchema: { type: "object", properties: { name: { type: "string" }, age: { type: "integer", default: 30 }, score: { type: "number", default: 95.5 },
        verified: { type: "boolean", default: true }, status: { type: "string", enum: ["active", "inactive"], default: "active" },
        template: { type: "string", oneOf: [{ const: "monthly-review", title: "Monthly review" }] } }, required: ["name", "template"] } });
    let mounted = render(<InlineAgentPrompt />);
    fireEvent.change(screen.getByRole("textbox", { name: "name" }), { target: { value: "Shanghai" } });
    const template = screen.getByRole("combobox", { name: "template" });
    const option = screen.getByRole("option", { name: "Monthly review" }) as HTMLOptionElement;
    fireEvent.change(template, { target: { value: option.value } });
    mounted.unmount(); mounted = render(<InlineAgentPrompt />);
    expect((screen.getByRole("textbox", { name: "name" }) as HTMLInputElement).value).toBe("Shanghai");
    fireEvent.click(screen.getByRole("button", { name: "继续" }));
    await waitFor(() => expect(mocks.sendPromptResponseCommand).toHaveBeenCalledWith(expect.objectContaining({
      response: { subtype: "success", response: { action: "accept", content: { name: "Shanghai", age: 30, score: 95.5, verified: true, status: "active", template: "monthly-review" } } },
    })));
  });

  it("cancels a structured MCP request with the same action contract", async () => {
    useAppStore.getState().setAskUser({ requestId: "structured-cancel", conversationId: "conv-inline", question: "City",
      inputSchema: { type: "object", properties: { city: { type: "string" } }, required: ["city"] } });
    render(<InlineAgentPrompt />);
    fireEvent.click(screen.getByRole("button", { name: "取消" }));
    await waitFor(() => expect(mocks.sendPromptResponseCommand).toHaveBeenCalledWith(expect.objectContaining({ response: { subtype: "success", response: { action: "cancel" } } })));
  });
  beforeEach(() => {
    localStorage.removeItem("minicode.agentPromptDrafts");
    mocks.sendClientCommand.mockClear();
    mocks.sendClientCommandAwaitResult.mockClear();
    mocks.sendPromptResponseCommand.mockClear();
    useAppStore.setState({
      conversationId: "conv-inline",
      promptDrafts: {},
      pendingApproval: null,
      approvalQueue: [],
      pendingDiffReview: null,
      diffReviewQueue: [],
      diffReview: null,
      pendingAskUser: null,
      askUserQueue: [],
      runtimeSession: null,
    });
  });

  afterEach(() => {
    cleanup();
  });

  it("keeps a chosen answer through a conversation switch and clears its saved draft only after submission", async () => {
    useAppStore.getState().setAskUser({ requestId: "draft-answer", conversationId: "conv-inline", question: "Which view?",
      options: [{ label: "Code", value: "code" }, { label: "Preview", value: "preview" }] });
    render(<InlineAgentPrompt />);
    fireEvent.click(screen.getByRole("radio", { name: /Preview/ }));
    expect(mocks.sendPromptResponseCommand).not.toHaveBeenCalled();
    act(() => useAppStore.setState({ conversationId: "other" }));
    expect(screen.queryByText("Which view?")).toBeNull();
    act(() => useAppStore.setState({ conversationId: "conv-inline", promptDrafts: loadPromptDrafts() }));
    expect(screen.getByRole("radio", { name: /Preview/ }).getAttribute("aria-checked")).toBe("true");
    fireEvent.click(screen.getByRole("button", { name: "继续" }));
    await waitFor(() => expect(screen.queryByText("Which view?")).toBeNull());
    expect(loadPromptDrafts()).toEqual({});
    expect(mocks.sendPromptResponseCommand).toHaveBeenCalledWith(expect.objectContaining({ response: expect.objectContaining({ response: { answer: "preview" } }) }));
  });

  it("restores edited plans and rejection feedback after leaving their owner", () => {
    useAppStore.getState().setApproval({ requestId: "draft-plan", conversationId: "conv-inline", toolName: "exit_plan_mode",
      args: { plan: "# Initial plan" } });
    render(<InlineAgentPrompt />);
    fireEvent.click(screen.getByRole("button", { name: "编辑计划" }));
    fireEvent.change(screen.getByRole("textbox", { name: "编辑计划" }), { target: { value: "# Revised plan\nKeep the current layout." } });
    fireEvent.click(screen.getByRole("button", { name: "拒绝计划" }));
    fireEvent.change(screen.getByRole("textbox", { name: "计划拒绝反馈" }), { target: { value: "Complete the existing chain first." } });
    act(() => useAppStore.setState({ conversationId: "other" }));
    act(() => useAppStore.setState({ conversationId: "conv-inline", promptDrafts: loadPromptDrafts() }));
    expect((screen.getByRole("textbox", { name: "编辑计划" }) as HTMLTextAreaElement).value).toBe("# Revised plan\nKeep the current layout.");
    expect((screen.getByRole("textbox", { name: "计划拒绝反馈" }) as HTMLTextAreaElement).value).toBe("Complete the existing chain first.");
    expect(mocks.sendPromptResponseCommand).not.toHaveBeenCalled();
    act(() => useAppStore.getState().clearApproval("draft-plan"));
    expect(loadPromptDrafts()).toEqual({});
  });

  it("keeps authentication input transient instead of saving it with ordinary answers", () => {
    useAppStore.getState().setAskUser({ requestId: "auth-draft", conversationId: "conv-inline", question: "Credential", secret: true });
    render(<InlineAgentPrompt />);
    fireEvent.change(screen.getByLabelText("输入认证密钥"), { target: { value: "test-credential" } });
    expect(loadPromptDrafts()).toEqual({});
    act(() => useAppStore.setState({ conversationId: "other" }));
    act(() => useAppStore.setState({ conversationId: "conv-inline" }));
    expect((screen.getByLabelText("输入认证密钥") as HTMLInputElement).value).toBe("");
  });

  it.each(["approval", "plan", "diff", "answer", "cancel"])(
    "keeps an unresolved %s prompt visible and retryable after semantic refusal",
    async (kind) => {
      let finish!: (result: { type: "command.result"; command: string; level: string; message: string; data: {} }) => void;
      mocks.sendPromptResponseCommand.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
      if (kind === "approval" || kind === "plan") {
        useAppStore.getState().setApproval({ requestId: "unconfirmed", conversationId: "conv-inline",
          toolName: kind === "plan" ? "exit_plan_mode" : "write_file", args: kind === "plan" ? { plan: "# Plan\nImplement verified behavior" } : {} });
      } else if (kind === "diff") {
        useAppStore.getState().setDiffReview({ requestId: "unconfirmed", conversationId: "conv-inline", diff: "+proposed" });
      } else {
        useAppStore.getState().setAskUser({ requestId: "unconfirmed", conversationId: "conv-inline", question: "Still unresolved?" });
      }
      render(<InlineAgentPrompt />);
      if (kind === "answer") fireEvent.change(screen.getByPlaceholderText("输入你的回答…"), { target: { value: "yes" } });
      const label = kind === "approval" ? "允许使用工具" : kind === "plan" ? "批准计划并开始实现"
        : kind === "diff" ? "允许文件更改" : kind === "answer" ? "发送" : "取消";
      fireEvent.click(screen.getByRole("button", { name: label }));
      expect((screen.getByRole("button", { name: label }) as HTMLButtonElement).disabled).toBe(true);
      await act(async () => { await Promise.resolve(); });
      expect(mocks.sendPromptResponseCommand).toHaveBeenCalledOnce();
      await act(async () => finish({ type: "command.result", command: kind === "cancel" ? "control_cancel_request" : "control_response",
        level: "error", message: "The request was not accepted; retry explicitly", data: {} }));
      expect(screen.getByText("The request was not accepted; retry explicitly")).toBeTruthy();
      expect((screen.getByRole("button", { name: label }) as HTMLButtonElement).disabled).toBe(false);
      expect(mocks.sendPromptResponseCommand).toHaveBeenCalledOnce();
      fireEvent.click(screen.getByRole("button", { name: label }));
      await waitFor(() => expect(screen.queryByRole("button", { name: label })).toBeNull());
      expect(mocks.sendPromptResponseCommand).toHaveBeenCalledTimes(2);
    },
  );

  it.each(["comments", "partial"])("retains DiffPanel %s review until the semantic outcome", async (action) => {
    let fail!: (reason: Error) => void;
    mocks.sendPromptResponseCommand.mockImplementationOnce(() => new Promise((_resolve, reject) => { fail = reject; }));
    const review = { requestId: "panel-unconfirmed", conversationId: "conv-inline", diff: "+new",
      files: [{ path: "file.txt" }], status: "pending" as const, fileDecisions: { "file.txt": "approved" as const }, lineComments: [] };
    useAppStore.getState().setDiffReview({ requestId: review.requestId, conversationId: review.conversationId, diff: review.diff, reviewState: review });
    const pending = action === "comments" ? useAppStore.getState().submitDiffReviewWithComments() : useAppStore.getState().submitPartialApproval();
    expect(useAppStore.getState().pendingDiffReview?.requestId).toBe(review.requestId);
    expect(useAppStore.getState().diffReview?.status).toBe("submitted");
    fail(new Error("command.persistence"));
    await pending;
    expect(useAppStore.getState().pendingDiffReview?.requestId).toBe(review.requestId);
    expect(useAppStore.getState().diffReview).toMatchObject({ status: "error", error: "command.persistence" });
  });

  it("responds to control approval prompts with control_response", () => {
    useAppStore.setState({
      pendingApproval: {
        requestId: "ctrl-approval",
        conversationId: "conv-inline",
        toolName: "write_file",
        args: { path: "demo.txt" },
        protocol: "control",
      },
    });

    render(<InlineAgentPrompt />);
    fireEvent.click(screen.getByRole("button", { name: "允许使用工具" }));

    expect(mocks.sendPromptResponseCommand).toHaveBeenCalledWith({
      type: "control_response",
      request_id: "ctrl-approval",
      conversation_id: "conv-inline",
      response: {
        subtype: "success",
        response: { action: "approve" },
      },
    });
  });

  it("explains an unisolated network boundary and requires individual command approval", () => {
    useAppStore.setState({
      pendingApproval: {
        requestId: "network-command",
        conversationId: "conv-inline",
        toolName: "run_command",
        args: { command: "python -V" },
        networkUnisolated: true,
      },
      approvalQueue: [{
        requestId: "next-command",
        conversationId: "conv-inline",
        toolName: "run_command",
        args: { command: "python -m pytest" },
        networkUnisolated: true,
      }],
    });

    render(<InlineAgentPrompt />);

    expect(screen.getByRole("alert").textContent).toContain("无法隔离网络");
    expect(screen.queryByRole("button", { name: /全局始终允许/ })).toBeNull();
    expect(screen.queryByRole("button", { name: "允许所有未提升权限的待处理工具请求" })).toBeNull();
  });

  it("offers once or conversation approval and keeps owner-scoped requests pending until acknowledged", async () => {
    let accept!: (result: { type: "command.result"; command: string; level: string; message: string; data: {} }) => void;
    mocks.sendPromptResponseCommand.mockImplementationOnce(() => new Promise((resolve) => { accept = resolve; }));
    useAppStore.setState({ pendingApproval: {
      requestId: "conversation-approval", conversationId: "conv-inline", turnId: "turn-approval", messageId: "message-approval",
      toolName: "run_command", args: { command: "git status" },
    } });
    render(<InlineAgentPrompt />);
    expect(screen.getByText("权限")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /全局|补充说明|全部允许/ })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /选择允许范围/ }));
    fireEvent.click(screen.getByRole("option", { name: "允许此次对话" }));
    expect(mocks.sendPromptResponseCommand).toHaveBeenCalledWith({
      type: "control_response", request_id: "conversation-approval", conversation_id: "conv-inline",
      turn_id: "turn-approval", message_id: "message-approval",
      response: { subtype: "success", response: { action: "approve", remember_for_session: true } },
    });
    expect(useAppStore.getState().pendingApproval?.requestId).toBe("conversation-approval");
    expect(mocks.sendClientCommandAwaitResult).not.toHaveBeenCalled();
    await act(async () => accept({ type: "command.result", command: "control_response", level: "success", message: "", data: {} }));
    expect(useAppStore.getState().pendingApproval).toBeNull();
  });

  it.each(["prompt", "writes"] as const)("keeps Source MCP %s approvals to one invocation", (mode) => {
    useAppStore.setState({ pendingApproval: {
      requestId: "source-mcp-approval", conversationId: "conv-inline", toolName: "mcp__source__operation", args: { value: "actual" },
      mcpApproval: { server: "source", tool_name: "operation", approval_mode: mode, allow_session_remember: false },
    } });
    render(<InlineAgentPrompt />);
    expect(screen.queryByRole("button", { name: /选择允许范围/ })).toBeNull();
    expect(screen.getByRole("button", { name: "允许使用工具" })).toBeTruthy();
  });

  it.each(["multi_agent_v1__spawn_agent", "send_input"])("renders %s approval text without exposing routing ids", toolName => {
    const message = "Review the selected project.";
    useAppStore.setState({ pendingApproval: { requestId: "v1-approval", conversationId: "conv-inline",
      toolName, args: toolName === "send_input" ? { target: "subagent-1a2b3c4d", message } : { message, fork_context: false } },
      subagents: [{ id: "subagent-1a2b3c4d", role: "worker", status: "running", displayName: "Review" }] });
    const view = render(<InlineAgentPrompt />);
    expect(view.container.textContent).toContain(message);
    expect(view.container.textContent).not.toContain("subagent-1a2b3c4d");
    expect(view.container.textContent).not.toContain(toolName);
    expect(screen.getByRole("button", { name: "允许使用工具" })).toBeTruthy();
  });

  it("uses permission shortcuts only outside editable text", () => {
    useAppStore.setState({ pendingApproval: { requestId: "keyboard-approval", conversationId: "conv-inline",
      toolName: "read_file", args: { path: "index.html" } } });
    render(<><InlineAgentPrompt /><textarea aria-label="Draft" /></>);
    fireEvent.keyDown(screen.getByRole("textbox", { name: "Draft" }), { key: "Enter" });
    expect(mocks.sendPromptResponseCommand).not.toHaveBeenCalled();
    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(mocks.sendPromptResponseCommand).toHaveBeenCalledWith(expect.objectContaining({
      response: { subtype: "success", response: { action: "reject" } },
    }));
  });

  it("sends rejection feedback when rejecting a completed plan", async () => {
    useAppStore.setState({
      pendingApproval: {
        requestId: "plan-rejection",
        conversationId: "conv-inline",
        toolName: "exit_plan_mode",
        args: { plan: "# Implementation plan\n\nChange the runtime." },
        protocol: "control",
      },
    });

    render(<InlineAgentPrompt />);
    fireEvent.click(screen.getByRole("button", { name: "拒绝计划" }));
    fireEvent.change(screen.getByRole("textbox", { name: "计划拒绝反馈" }), {
      target: { value: "先补充回滚步骤" },
    });
    fireEvent.click(screen.getByRole("button", { name: "提交计划拒绝反馈" }));

    await waitFor(() => expect(mocks.sendPromptResponseCommand).toHaveBeenCalledWith({
      type: "control_response",
      request_id: "plan-rejection",
      conversation_id: "conv-inline",
      response: {
        subtype: "success",
        response: { action: "reject", feedback: "先补充回滚步骤" },
      },
    }));
  });

  it("responds to control ask-user prompts with control_response", () => {
    useAppStore.setState({
      pendingAskUser: {
        requestId: "ctrl-ask",
        conversationId: "conv-inline",
        question: "Proceed?",
        protocol: "control",
      },
    });

    render(<InlineAgentPrompt />);
    fireEvent.change(screen.getByPlaceholderText("输入你的回答…"), {
      target: { value: "yes" },
    });
    fireEvent.click(screen.getByRole("button", { name: "发送" }));

    expect(mocks.sendPromptResponseCommand).toHaveBeenCalledWith({
      type: "control_response",
      request_id: "ctrl-ask",
      conversation_id: "conv-inline",
      response: {
        subtype: "success",
        response: { answer: "yes" },
      },
    });
  });

  it("keeps short plans directly readable without an unnecessary disclosure control", () => {
    useAppStore.setState({
      pendingApproval: {
        requestId: "short-plan",
        conversationId: "conv-inline",
        toolName: "exit_plan_mode",
        args: { plan: "# Small change\n\nUpdate the button label." },
      },
    });

    render(<InlineAgentPrompt />);
    expect(screen.getByText("Update the button label.")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "展开计划" })).toBeNull();
    expect(screen.queryByRole("button", { name: "收起计划" })).toBeNull();
  });

  it("expands and collapses a long plan while preserving its full content through edit and approval", () => {
    const plan = `# Detailed plan\n\n${Array.from({ length: 18 }, (_, index) => `- Step ${index + 1}`).join("\n")}\n\nFinal exact text.  `;
    useAppStore.setState({
      pendingApproval: {
        requestId: "long-plan",
        conversationId: "conv-inline",
        turnId: "plan-turn",
        messageId: "plan-message",
        toolName: "exit_plan_mode",
        args: { plan },
      },
    });

    render(<InlineAgentPrompt />);
    expect(screen.getByRole("button", { name: "展开计划" }).getAttribute("aria-expanded")).toBe("false");
    expect(screen.getByText("Step 18")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "展开计划" }));
    expect(screen.getByRole("button", { name: "收起计划" }).getAttribute("aria-expanded")).toBe("true");
    fireEvent.click(screen.getByRole("button", { name: "收起计划" }));
    expect(screen.getByRole("button", { name: "展开计划" }).getAttribute("aria-expanded")).toBe("false");

    fireEvent.click(screen.getByRole("button", { name: "编辑计划" }));
    const editor = screen.getByRole("textbox", { name: "编辑计划" }) as HTMLTextAreaElement;
    expect(editor.value).toBe(plan);
    expect(screen.queryByRole("button", { name: "展开计划" })).toBeNull();
    const editedPlan = `${plan}\n\nOne additional requirement.  `;
    fireEvent.change(editor, { target: { value: editedPlan } });
    fireEvent.click(screen.getByRole("button", { name: "预览计划" }));
    expect(screen.getByText("One additional requirement.")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "批准计划并开始实现" }));

    expect(mocks.sendPromptResponseCommand).toHaveBeenCalledWith({
      type: "control_response",
      request_id: "long-plan",
      conversation_id: "conv-inline",
      turn_id: "plan-turn",
      message_id: "plan-message",
      response: { subtype: "success", response: { action: "approve", plan: editedPlan } },
    });
  });

  it("starts a different long plan collapsed with its own original content", () => {
    const plan = `# Current plan\n\n${"Detailed requirement.\n".repeat(18)}`;
    const approval = {
      requestId: "current-plan",
      conversationId: "conv-inline",
      toolName: "exit_plan_mode",
      args: { plan },
    };
    useAppStore.setState({ pendingApproval: approval });
    render(<InlineAgentPrompt />);
    fireEvent.click(screen.getByRole("button", { name: "展开计划" }));
    expect(screen.getByRole("button", { name: "收起计划" })).toBeTruthy();

    const nextPlan = plan.replace("Current plan", "Next plan");
    act(() => useAppStore.setState({
      pendingApproval: { ...approval, requestId: "next-plan", args: { plan: nextPlan } },
    }));
    expect(screen.getByRole("button", { name: "展开计划" }).getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByRole("button", { name: "收起计划" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "编辑计划" }));
    expect((screen.getByRole("textbox", { name: "编辑计划" }) as HTMLTextAreaElement).value).toBe(nextPlan);
    expect(mocks.sendPromptResponseCommand).not.toHaveBeenCalled();
  });

  it.each(["", " \n "])("blocks approval of an empty teammate plan while retaining rejection", async (planContent) => {
    useAppStore.setState({
      pendingAskUser: {
        requestId: "empty-teammate-plan",
        conversationId: "conv-inline",
        question: "Review the teammate plan",
        planReview: { subagentId: "teammate-1", teammateName: "builder", planContent },
      },
    });

    render(<InlineAgentPrompt />);
    const approve = screen.getByRole("button", { name: "批准子智能体的计划" }) as HTMLButtonElement;
    expect(approve.disabled).toBe(true);
    fireEvent.click(approve);
    expect(mocks.sendClientCommandAwaitResult).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "拒绝子智能体的计划" }));

    expect(mocks.sendClientCommandAwaitResult).toHaveBeenCalledWith({
      type: "subagent.plan_review",
      subagent_id: "teammate-1",
      request_id: "empty-teammate-plan",
      approved: false,
      conversation_id: "conv-inline",
    }, "subagent.plan_review");
    await waitFor(() => expect(useAppStore.getState().pendingAskUser).toBeNull());
  });

  it("selects an ask-user option without sending and confirms its exact value with Continue", () => {
    useAppStore.setState({
      pendingAskUser: {
        requestId: "ctrl-choice",
        conversationId: "conv-inline",
        turnId: "turn-choice",
        messageId: "message-choice",
        question: "删除临时文件吗？",
        protocol: "control",
        options: [
          { label: "删除", value: "delete" },
          { label: "不删除", value: "keep", description: "保留工作区中的临时文件" },
        ],
      },
    });

    render(<InlineAgentPrompt />);

    expect(screen.getByText("A")).toBeTruthy();
    expect(screen.getByText("B")).toBeTruthy();
    expect(screen.getByText("C")).toBeTruthy();
    expect(screen.getByText("自定义回答")).toBeTruthy();
    expect(screen.getByText("保留工作区中的临时文件")).toBeTruthy();
    expect((screen.getByRole("button", { name: "继续" }) as HTMLButtonElement).disabled).toBe(true);

    const keepOption = screen.getByRole("radio", { name: /不删除/ });
    fireEvent.click(keepOption);

    expect(keepOption.getAttribute("aria-checked")).toBe("true");
    expect(mocks.sendPromptResponseCommand).not.toHaveBeenCalled();
    expect((screen.getByRole("button", { name: "继续" }) as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "继续" }));

    expect(mocks.sendPromptResponseCommand).toHaveBeenCalledWith({
      type: "control_response",
      request_id: "ctrl-choice",
      conversation_id: "conv-inline",
      turn_id: "turn-choice",
      message_id: "message-choice",
      response: {
        subtype: "success",
        response: { answer: "keep" },
      },
    });
  });

  it("switches exclusively between options and custom input and submits custom text through the same form", () => {
    useAppStore.setState({
      pendingAskUser: {
        requestId: "custom-choice",
        conversationId: "conv-inline",
        question: "Choose a direction",
        options: [{ label: "Suggested direction", value: "suggested" }],
      },
    });

    render(<InlineAgentPrompt />);
    const option = screen.getByRole("radio", { name: /Suggested direction/ });
    const input = screen.getByRole("textbox", { name: "回答 Agent 的问题" }) as HTMLInputElement;
    fireEvent.change(input, { target: { value: "earlier custom answer" } });
    fireEvent.click(option);
    expect(input.value).toBe("");
    expect(option.getAttribute("aria-checked")).toBe("true");

    fireEvent.focus(input);
    expect(option.getAttribute("aria-checked")).toBe("true");
    expect((screen.getByRole("button", { name: "继续" }) as HTMLButtonElement).disabled).toBe(false);
    fireEvent.change(input, { target: { value: "  My own direction  " } });
    expect(option.getAttribute("aria-checked")).toBe("false");
    expect(mocks.sendPromptResponseCommand).not.toHaveBeenCalled();
    fireEvent.submit(input.form!);

    expect(mocks.sendPromptResponseCommand).toHaveBeenCalledWith({
      type: "control_response",
      request_id: "custom-choice",
      conversation_id: "conv-inline",
      response: { subtype: "success", response: { answer: "  My own direction  " } },
    });
  });

  it("preserves an option through empty-input focus and keyboard form confirmation", () => {
    useAppStore.setState({
      pendingAskUser: {
        requestId: "keyboard-choice", conversationId: "conv-inline", question: "Choose an answer",
        options: [{ label: "Keep this choice", value: "retained-option" }],
      },
    });
    render(<InlineAgentPrompt />);
    fireEvent.click(screen.getByRole("radio", { name: /Keep this choice/ }));
    const input = screen.getByRole("textbox", { name: "回答 Agent 的问题" }) as HTMLInputElement;
    fireEvent.focus(input);
    fireEvent.submit(input.form!);
    expect(mocks.sendPromptResponseCommand).toHaveBeenCalledWith({
      type: "control_response", request_id: "keyboard-choice", conversation_id: "conv-inline",
      response: { subtype: "success", response: { answer: "retained-option" } },
    });
  });

  it.each(["refused", "failed"])("retains a selected option after a %s submission for an explicit retry", async (outcome) => {
    if (outcome === "refused") {
      mocks.sendPromptResponseCommand.mockResolvedValueOnce({
        type: "command.result", command: "control_response", level: "error", message: "Answer was not accepted", data: {},
      });
    } else {
      mocks.sendPromptResponseCommand.mockRejectedValueOnce(new Error("Answer was not accepted"));
    }
    useAppStore.setState({
      pendingAskUser: {
        requestId: "retry-choice",
        conversationId: "conv-inline",
        question: "Choose an answer",
        allowCustom: false,
        options: [{ label: "Displayed label", value: "actual-option-id" }],
      },
    });

    render(<InlineAgentPrompt />);
    fireEvent.click(screen.getByRole("radio", { name: /Displayed label/ }));
    fireEvent.click(screen.getByRole("button", { name: "继续" }));
    await screen.findByText("Answer was not accepted");
    expect(screen.getByRole("radio", { name: /Displayed label/ }).getAttribute("aria-checked")).toBe("true");
    expect((screen.getByRole("button", { name: "继续" }) as HTMLButtonElement).disabled).toBe(false);
    expect(useAppStore.getState().pendingAskUser?.requestId).toBe("retry-choice");
    expect(mocks.sendPromptResponseCommand).toHaveBeenCalledOnce();

    fireEvent.click(screen.getByRole("button", { name: "继续" }));
    await waitFor(() => expect(useAppStore.getState().pendingAskUser).toBeNull());
    const expectedCommand = {
      type: "control_response",
      request_id: "retry-choice",
      conversation_id: "conv-inline",
      response: { subtype: "success", response: { answer: "actual-option-id" } },
    };
    expect(mocks.sendPromptResponseCommand).toHaveBeenNthCalledWith(1, expectedCommand);
    expect(mocks.sendPromptResponseCommand).toHaveBeenNthCalledWith(2, expectedCommand);
  });

  it("moves through a single choice group with arrow and boundary keys without submitting", () => {
    useAppStore.setState({
      pendingAskUser: {
        requestId: "keyboard-navigation", conversationId: "conv-inline", question: "选择一个方向",
        options: [
          { label: "界面", value: "ui" },
          { label: "编辑器", value: "editor" },
          { label: "预览", value: "preview" },
        ],
      },
    });
    render(<InlineAgentPrompt />);
    expect(screen.getByRole("radiogroup", { name: "选择一个方向" })).toBeTruthy();
    const choices = screen.getAllByRole("radio") as HTMLButtonElement[];
    expect(choices.map((choice) => choice.tabIndex)).toEqual([0, -1, -1]);
    choices[0].focus();
    fireEvent.keyDown(choices[0], { key: "ArrowDown" });
    expect(document.activeElement).toBe(choices[1]);
    expect(choices[1].getAttribute("aria-checked")).toBe("true");
    expect(choices.map((choice) => choice.tabIndex)).toEqual([-1, 0, -1]);
    fireEvent.keyDown(choices[1], { key: "End" });
    expect(document.activeElement).toBe(choices[2]);
    fireEvent.keyDown(choices[2], { key: "ArrowRight" });
    expect(document.activeElement).toBe(choices[0]);
    fireEvent.keyDown(choices[0], { key: "ArrowUp" });
    expect(document.activeElement).toBe(choices[2]);
    fireEvent.keyDown(choices[2], { key: "Home" });
    expect(document.activeElement).toBe(choices[0]);
    expect(mocks.sendPromptResponseCommand).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "继续" }));
    expect(mocks.sendPromptResponseCommand).toHaveBeenCalledWith(expect.objectContaining({
      response: { subtype: "success", response: { answer: "ui" } },
    }));
  });

  it.each([{ isComposing: true }, { keyCode: 229 }])("keeps Enter inside IME composition before explicit answer submission: %j", (composition) => {
    useAppStore.setState({
      pendingAskUser: { requestId: "ime-answer", conversationId: "conv-inline", question: "描述你的想法" },
    });
    render(<InlineAgentPrompt />);
    const input = screen.getByRole("textbox", { name: "回答 Agent 的问题" }) as HTMLInputElement;
    fireEvent.change(input, { target: { value: "继续完善编辑器" } });
    const allowsDefaultSubmission = fireEvent.keyDown(input, { key: "Enter", ...composition });
    expect(allowsDefaultSubmission).toBe(false);
    expect(input.value).toBe("继续完善编辑器");
    expect(mocks.sendPromptResponseCommand).not.toHaveBeenCalled();
    expect(fireEvent.keyDown(input, { key: "Enter", isComposing: false })).toBe(true);
    fireEvent.submit(input.form!);
    expect(mocks.sendPromptResponseCommand).toHaveBeenCalledWith(expect.objectContaining({
      response: { subtype: "success", response: { answer: "继续完善编辑器" } },
    }));
  });

  it("shows pending submission and locks the selected answer until the result arrives", async () => {
    let finish!: (result: { type: "command.result"; command: string; level: string; message: string; data: {} }) => void;
    mocks.sendPromptResponseCommand.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    useAppStore.setState({
      pendingAskUser: {
        requestId: "pending-answer", conversationId: "conv-inline", question: "选择一个方向",
        options: [{ label: "完善当前版本", value: "increment" }, { label: "重新设计", value: "redesign" }],
      },
    });
    render(<InlineAgentPrompt />);
    const choices = screen.getAllByRole("radio") as HTMLButtonElement[];
    fireEvent.click(choices[0]);
    fireEvent.click(screen.getByRole("button", { name: "继续" }));
    expect(screen.getByRole("status").textContent).toBe("正在提交…");
    expect(choices.every((choice) => choice.disabled)).toBe(true);
    expect((screen.getByRole("textbox") as HTMLInputElement).disabled).toBe(true);
    fireEvent.click(choices[1]);
    expect(choices[0].getAttribute("aria-checked")).toBe("true");
    expect(mocks.sendPromptResponseCommand).toHaveBeenCalledOnce();
    await act(async () => finish({ type: "command.result", command: "control_response", level: "error", message: "连接中断，请重试", data: {} }));
    expect(screen.getByRole("alert").textContent).toBe("连接中断，请重试");
    expect(choices.every((choice) => !choice.disabled)).toBe(true);
    expect(choices[0].getAttribute("aria-checked")).toBe("true");
    expect(screen.getByRole("status").textContent).toBe("选好后点击继续");
  });

  it("keeps plan reading keyboard accessible and preserves edited content after a rejected submission", async () => {
    let finish!: (result: { type: "command.result"; command: string; level: string; message: string; data: {} }) => void;
    mocks.sendPromptResponseCommand.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    const plan = `# 计划\n\n${"- 完善一个交互细节\n".repeat(18)}`;
    useAppStore.setState({
      pendingApproval: {
        requestId: "readable-plan", conversationId: "conv-inline", toolName: "exit_plan_mode", args: { plan },
      },
    });
    render(<InlineAgentPrompt />);
    const document = screen.getByRole("region", { name: "计划内容" });
    const expand = screen.getByRole("button", { name: "展开计划" });
    expect(expand.getAttribute("aria-controls")).toBe(document.id);
    expect(document.getAttribute("tabindex")).toBeNull();
    fireEvent.click(expand);
    expect(document.tabIndex).toBe(0);
    fireEvent.click(screen.getByRole("button", { name: "编辑计划" }));
    const editor = screen.getByRole("textbox", { name: "编辑计划" }) as HTMLTextAreaElement;
    const revised = `${plan}\n- 保留现有动画`;
    fireEvent.change(editor, { target: { value: revised } });
    fireEvent.click(screen.getByRole("button", { name: "批准计划并开始实现" }));
    expect(editor.disabled).toBe(true);
    expect(screen.getByRole("status").textContent).toBe("正在提交计划…");
    await act(async () => finish({ type: "command.result", command: "control_response", level: "error", message: "计划尚未接受", data: {} }));
    expect(editor.disabled).toBe(false);
    expect(editor.value).toBe(revised);
    expect(screen.getByRole("alert").textContent).toBe("计划尚未接受");
  });

  it("keeps the prompt focused on the question without a technical action disclosure", () => {
    useAppStore.setState({
      pendingAskUser: { requestId: "diagnostic-prompt", conversationId: "conv-inline", question: "继续吗？" },
    });
    render(<InlineAgentPrompt />);
    expect(screen.getByText("继续吗？")).toBeTruthy();
    expect(screen.queryByText("更多操作")).toBeNull();
    expect(screen.queryByRole("button", { name: "技术诊断" })).toBeNull();
  });

  it.each(["approval", "diff", "question"])("does not add %s technical controls to a scoped side prompt", (kind) => {
    const owner = { requestId: "side-diagnostic", conversationId: "side-owner" };
    useAppStore.setState({ conversationId: "parent-owner", inspectorEntries: [], inspectorFocus: null,
      ...(kind === "approval" ? { pendingApproval: { ...owner, toolName: "read_file", args: { path: "side.ts" } } }
        : kind === "diff" ? { pendingDiffReview: { ...owner, diff: "+side" } }
        : { pendingAskUser: { ...owner, question: "Continue the side task?" } }) });
    render(<InlineAgentPrompt conversationId="side-owner" />);
    expect(screen.queryByText("更多操作")).toBeNull();
    expect(screen.queryByRole("button", { name: "技术诊断" })).toBeNull();
    const state = useAppStore.getState();
    expect(state.inspectorFocus).toBeNull();
    expect(state.inspectorEntries).toEqual([]);
  });

  it.each(["option", "custom"])("resets a local %s answer when switching to a different request", (answerMode) => {
    const question = {
      requestId: "previous-question",
      conversationId: "conv-inline",
      question: "Previous question",
      options: [{ label: "Choose this", value: "chosen" }],
    };
    useAppStore.setState({ pendingAskUser: question });
    render(<InlineAgentPrompt />);
    if (answerMode === "option") {
      fireEvent.click(screen.getByRole("radio", { name: /Choose this/ }));
    } else {
      fireEvent.change(screen.getByRole("textbox", { name: "回答 Agent 的问题" }), { target: { value: "Previous answer" } });
    }
    expect((screen.getByRole("button", { name: "继续" }) as HTMLButtonElement).disabled).toBe(false);

    act(() => useAppStore.setState({
      pendingAskUser: { ...question, requestId: "next-question", question: "Next question" },
    }));
    expect(screen.getByText("Next question")).toBeTruthy();
    expect(screen.getByRole("radio", { name: /Choose this/ }).getAttribute("aria-checked")).toBe("false");
    expect((screen.getByRole("textbox", { name: "回答 Agent 的问题" }) as HTMLInputElement).value).toBe("");
    expect((screen.getByRole("button", { name: "继续" }) as HTMLButtonElement).disabled).toBe(true);
    expect(mocks.sendPromptResponseCommand).not.toHaveBeenCalled();
  });

  it("shows the provider and distinct prompt context for control elicitations", () => {
    useAppStore.setState({
      pendingAskUser: {
        requestId: "provider-auth",
        conversationId: "conv-inline",
        protocol: "control",
        provider: "github-copilot",
        prompt: "Complete device authorization in the browser first.",
        question: "Enter the verification code",
      },
    });

    render(<InlineAgentPrompt />);

    expect(screen.getByText("认证提供商：github-copilot")).toBeTruthy();
    expect(screen.getByText("Complete device authorization in the browser first.")).toBeTruthy();
    expect(screen.getByText("Enter the verification code")).toBeTruthy();
  });

  it("renders provider secrets as password input and preserves the exact answer", () => {
    useAppStore.setState({
      pendingAskUser: {
        requestId: "provider-secret",
        conversationId: "conv-inline",
        protocol: "control",
        provider: "provider-one",
        question: "Enter the API key exactly",
        promptType: "secret",
        placeholder: "paste exactly",
        allowEmpty: false,
        allowCustom: true,
        secret: true,
      },
    });

    render(<InlineAgentPrompt />);
    const input = screen.getByPlaceholderText("paste exactly") as HTMLInputElement;
    expect(input.type).toBe("password");
    expect(input.autocomplete).toBe("new-password");

    fireEvent.change(input, { target: { value: "  sk-sensitive-value  " } });
    fireEvent.click(screen.getByRole("button", { name: "发送" }));

    expect(mocks.sendPromptResponseCommand).toHaveBeenCalledWith({
      type: "control_response",
      request_id: "provider-secret",
      conversation_id: "conv-inline",
      response: {
        subtype: "success",
        response: { answer: "  sk-sensitive-value  " },
      },
    });
  });

  it("allows an explicitly empty provider response and sends full owner data on cancel", () => {
    useAppStore.setState({
      pendingAskUser: {
        requestId: "provider-empty",
        conversationId: "conv-inline",
        turnId: "turn-auth",
        messageId: "message-auth",
        protocol: "control",
        provider: "provider-one",
        question: "Optional account label",
        allowEmpty: true,
        allowCustom: true,
      },
    });

    const { rerender } = render(<InlineAgentPrompt />);
    const sendButton = screen.getByRole("button", { name: "发送" }) as HTMLButtonElement;
    expect(sendButton.disabled).toBe(false);
    fireEvent.click(sendButton);
    expect(mocks.sendPromptResponseCommand).toHaveBeenLastCalledWith({
      type: "control_response",
      request_id: "provider-empty",
      conversation_id: "conv-inline",
      turn_id: "turn-auth",
      message_id: "message-auth",
      response: {
        subtype: "success",
        response: { answer: "" },
      },
    });

    useAppStore.setState({
      pendingAskUser: {
        requestId: "provider-cancel",
        conversationId: "conv-inline",
        turnId: "turn-auth",
        messageId: "message-auth",
        protocol: "control",
        provider: "provider-one",
        question: "Cancel this prompt",
        allowCustom: true,
      },
    });
    rerender(<InlineAgentPrompt />);
    fireEvent.click(screen.getByRole("button", { name: "取消" }));
    expect(mocks.sendPromptResponseCommand).toHaveBeenLastCalledWith({
      type: "control_cancel_request",
      request_id: "provider-cancel",
      conversation_id: "conv-inline",
      turn_id: "turn-auth",
      message_id: "message-auth",
    });
  });

  it("renders select-only provider prompts without custom input and submits the real option id", () => {
    useAppStore.setState({
      pendingAskUser: {
        requestId: "provider-select",
        conversationId: "conv-inline",
        protocol: "control",
        provider: "openai-codex",
        question: "Choose a login method",
        promptType: "select",
        allowEmpty: false,
        allowCustom: false,
        options: [
          { label: "Browser login", value: "browser", description: "Use a local callback page" },
          { label: "Device code login", value: "device_code" },
        ],
      },
    });

    render(<InlineAgentPrompt />);
    expect(screen.getByText("Use a local callback page")).toBeTruthy();
    expect(screen.queryByText("自定义回答")).toBeNull();
    expect(screen.queryByRole("textbox")).toBeNull();
    expect((screen.getByRole("button", { name: "继续" }) as HTMLButtonElement).disabled).toBe(true);

    fireEvent.click(screen.getByRole("radio", { name: /Device code login/ }));
    expect(mocks.sendPromptResponseCommand).not.toHaveBeenCalled();
    expect(screen.getByRole("radio", { name: /Device code login/ }).getAttribute("aria-checked")).toBe("true");
    fireEvent.click(screen.getByRole("button", { name: "继续" }));
    expect(mocks.sendPromptResponseCommand).toHaveBeenCalledWith({
      type: "control_response",
      request_id: "provider-select",
      conversation_id: "conv-inline",
      response: {
        subtype: "success",
        response: { answer: "device_code" },
      },
    });
  });

  it("renders generic approval argument summaries without tool-name routing", () => {
    useAppStore.setState({
      pendingApproval: {
        requestId: "cmd-approval",
        conversationId: "conv-inline",
        toolName: "run_command",
        args: { command: "npm run build", cwd: "frontend", url: "https://example.com/noise" },
      },
    });

    render(<InlineAgentPrompt />);

    expect(screen.getByText("npm run build")).toBeTruthy();
    expect(screen.getByTitle("url: https://example.com/noise")).toBeTruthy();
    expect(screen.queryByTitle("cwd: frontend")).toBeTruthy();
  });

  it("shows the server-owned approval deadline and highlights the last minute", () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
    vi.setSystemTime(new Date("2026-08-03T00:00:00Z"));
    useAppStore.setState({
      pendingApproval: {
        requestId: "expiring-approval",
        conversationId: "conv-inline",
        toolName: "run_command",
        args: { command: "npm test" },
        expiresAt: Date.now() + 59_000,
      },
    });

    render(<InlineAgentPrompt />);

    expect(screen.getByText(/将在 0:59 后过期/)).toBeTruthy();
    vi.useRealTimers();
  });

  it("uses Codex-style MCP names in approval prompts and their queue", () => {
    useAppStore.setState({
      pendingApproval: {
        requestId: "mcp-approval",
        conversationId: "conv-inline",
        toolName: "mcp__github__search_users",
        args: { query: "octocat" },
      },
      approvalQueue: [{
        requestId: "mcp-queued",
        conversationId: "conv-inline",
        toolName: "mcp__github__get_user",
        args: { login: "octocat" },
      }],
    });

    render(<InlineAgentPrompt />);

    expect(screen.getByText("允许使用 github.search_users？")).toBeTruthy();
    expect(screen.getByText("接下来：github.get_user")).toBeTruthy();
    expect(document.body.textContent).not.toContain("mcp__github__");
  });

  it("uses the same argument ordering for every approval tool", () => {
    useAppStore.setState({
      pendingApproval: {
        requestId: "fetch-approval",
        conversationId: "conv-inline",
        toolName: "web_fetch",
        args: { command: "curl https://example.com", url: "https://docs.example.com/page" },
      },
    });

    render(<InlineAgentPrompt />);

    expect(screen.getByText("curl https://example.com")).toBeTruthy();
    expect(screen.getByTitle("url: https://docs.example.com/page")).toBeTruthy();
  });

  it("renders diff approval stats with readable copy", () => {
    useAppStore.setState({
      pendingDiffReview: {
        requestId: "diff-approval",
        conversationId: "conv-inline",
        filePath: "src/app.ts",
        diff: "@@ -1 +1 @@\n-old\n+new",
      },
    });

    const { container } = render(<InlineAgentPrompt />);

    expect(screen.getByText(/src\/app\.ts/).textContent).toContain("+1 -1");
    expect(container.textContent).not.toContain("路");
  });

  it("shows and resolves queued diff and ask-user prompts owned by the active conversation", async () => {
    useAppStore.setState({
      pendingDiffReview: {
        requestId: "diff-other",
        conversationId: "conv-other",
        diff: "+other",
      },
      diffReviewQueue: [{
        requestId: "diff-inline",
        conversationId: "conv-inline",
        filePath: "src/queued.ts",
        diff: "@@ -1 +1 @@\n-old\n+queued",
      }],
      pendingAskUser: {
        requestId: "ask-other",
        conversationId: "conv-other",
        question: "Other question?",
      },
      askUserQueue: [{
        requestId: "ask-inline",
        conversationId: "conv-inline",
        question: "Active question?",
      }],
    });

    render(<InlineAgentPrompt />);

    expect(screen.getByText(/src\/queued\.ts/)).toBeTruthy();
    expect(screen.getByText("Active question?")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "允许文件更改" }));
    fireEvent.change(screen.getByPlaceholderText("输入你的回答…"), {
      target: { value: "continue" },
    });
    fireEvent.click(screen.getByRole("button", { name: "发送" }));

    await waitFor(() => expect(useAppStore.getState().diffReviewQueue).toEqual([]));
    await waitFor(() => expect(useAppStore.getState().askUserQueue).toEqual([]));

    const state = useAppStore.getState();
    expect(state.pendingDiffReview?.requestId).toBe("diff-other");
    expect(state.diffReviewQueue).toEqual([]);
    expect(state.pendingAskUser?.requestId).toBe("ask-other");
    expect(state.askUserQueue).toEqual([]);
  });

  it("keeps request_user_input question, draft, and focus across composing Enter/Escape before ordinary keys", async () => {
    useAppStore.getState().setAskUser({
      requestId: "req-input-ime",
      conversationId: "conv-inline",
      question: "First question?",
      requestUserInput: {
        toolCallId: "tool-ime",
        isBlocking: true,
        questions: [
          { id: "q1", header: "Q1", question: "First question?", isOther: true, options: [{ label: "Option A", description: "" }] },
          { id: "q2", header: "Q2", question: "Second question?", isOther: true, options: [{ label: "Option B", description: "" }] },
        ],
      },
    });

    render(<InlineAgentPrompt />);
    expect(screen.getByText("第 1 题，共 2 题")).toBeTruthy();
    const firstInput = screen.getByRole("textbox", { name: "回答当前问题" }) as HTMLTextAreaElement;
    fireEvent.change(firstInput, { target: { value: "第一题中文候选未确认" } });
    firstInput.focus();

    for (const composition of [{ isComposing: true }, { isComposing: false, keyCode: 229 }] as const) {
      for (const key of ["Enter", "Escape"] as const) {
        expect(fireEvent.keyDown(firstInput, { key, ...composition })).toBe(true);
        expect(screen.getByText("第 1 题，共 2 题")).toBeTruthy();
        expect(screen.getByRole("textbox", { name: "回答当前问题" })).toBe(firstInput);
        expect(firstInput.value).toBe("第一题中文候选未确认");
        expect(document.activeElement).toBe(firstInput);
        expect(mocks.sendPromptResponseCommand).not.toHaveBeenCalled();
      }
    }

    expect(fireEvent.keyDown(firstInput, { key: "Enter", isComposing: false })).toBe(false);
    expect(screen.getByText("第 2 题，共 2 题")).toBeTruthy();
    expect(mocks.sendPromptResponseCommand).not.toHaveBeenCalled();

    const secondInput = screen.getByRole("textbox", { name: "回答当前问题" }) as HTMLTextAreaElement;
    fireEvent.change(secondInput, { target: { value: "第二题确认" } });
    expect(fireEvent.keyDown(secondInput, { key: "Enter", isComposing: false })).toBe(false);
    await waitFor(() => expect(mocks.sendPromptResponseCommand).toHaveBeenCalledOnce());

    useAppStore.getState().setAskUser({
      requestId: "req-input-cancel-ime",
      conversationId: "conv-inline",
      question: "Single question?",
      requestUserInput: {
        toolCallId: "tool-cancel-ime",
        isBlocking: true,
        questions: [{ id: "only", header: "Only", question: "Single question?", isOther: true, options: [] }],
      },
    });
    const singleInput = await screen.findByRole("textbox", { name: "回答当前问题" }) as HTMLTextAreaElement;
    fireEvent.change(singleInput, { target: { value: "取消前的草稿" } });
    singleInput.focus();
    for (const composition of [{ isComposing: true }, { isComposing: false, keyCode: 229 }] as const) {
      expect(fireEvent.keyDown(singleInput, { key: "Escape", ...composition })).toBe(true);
      expect(singleInput.value).toBe("取消前的草稿");
      expect(document.activeElement).toBe(singleInput);
      expect(mocks.sendPromptResponseCommand).toHaveBeenCalledTimes(1);
    }
    expect(fireEvent.keyDown(singleInput, { key: "Escape", isComposing: false })).toBe(false);
    await waitFor(() => expect(mocks.sendPromptResponseCommand).toHaveBeenCalledTimes(2));
  });

  it("displays the requesting MCP server across queued URL elicitations, locales, opened state, and retry errors", async () => {
    const openSpy = vi.fn();
    vi.stubGlobal("open", openSpy);
    const receiveUrl = (id: string, serverName: string) => {
      const normalized = normalizeInboundServerEvent({
        type: "control_request",
        request_id: id,
        conversation_id: "conv-inline",
        turn_id: `turn-${id}`,
        message_id: `msg-${id}`,
        task_id: `task-${id}`,
        request: {
          subtype: "elicitation",
          tool_use_id: id,
          mode: "url",
          url: "https://auth.example.com/authorize",
          elicitation_id: `elicit-${id}`,
          mcp_server_name: serverName,
          prompt: "Authorize access in your browser.",
          question: "Authorize access in your browser.",
        },
      });
      expect(normalized).not.toBeNull();
      handleControlEvent(normalized!);
    };

    try {
      useAppStore.setState({
        mcpServers: [{ name: "oauth-server-a", title: "Alpha Docs MCP", status: "connected" }],
      });
      receiveUrl("url-req-a", "oauth-server-a");
      receiveUrl("url-req-b", "oauth-server-b");

      const view = render(<InlineAgentPrompt />);
      expect(screen.getByText("由 Alpha Docs MCP 请求")).toBeTruthy();

      view.rerender(<LanguageProvider locale="en-US"><InlineAgentPrompt /></LanguageProvider>);
      expect(screen.getByText("Requested by Alpha Docs MCP")).toBeTruthy();
      view.rerender(<InlineAgentPrompt />);

      fireEvent.click(screen.getByRole("button", { name: "拒绝" }));
      await waitFor(() => expect(screen.getByText("由 oauth-server-b 请求")).toBeTruthy());
      expect(screen.queryByText("由 Alpha Docs MCP 请求")).toBeNull();

      await act(async () => { fireEvent.click(screen.getByRole("button", { name: "打开链接" })); });
      expect(openSpy).toHaveBeenCalledWith("https://auth.example.com/authorize", "_blank", "noopener,noreferrer");
      expect(screen.getByRole("button", { name: "继续" })).toBeTruthy();
      expect(screen.getByText("由 oauth-server-b 请求")).toBeTruthy();

      mocks.sendPromptResponseCommand.mockResolvedValueOnce({
        type: "command.result",
        command: "control_response",
        level: "error",
        message: "Authorization not verified",
        data: {},
      });
      fireEvent.click(screen.getByRole("button", { name: "继续" }));
      await waitFor(() => expect(screen.getByRole("alert").textContent).toBe("Authorization not verified"));
      expect(screen.getByText("由 oauth-server-b 请求")).toBeTruthy();
    } finally {
      vi.unstubAllGlobals();
      useAppStore.setState({ mcpServers: [] });
    }
  });

  it("grows the Other textarea for multiline Chinese answers, restores its height across question navigation and A/B switches, and caps overflow at max-height", async () => {
    let scrollHeightValue = 30;
    let maxHeightValue = "188px";
    let resizeCallback: ResizeObserverCallback | null = null;
    class PromptResizeObserver {
      constructor(callback: ResizeObserverCallback) { resizeCallback = callback; }
      observe() {}
      unobserve() {}
      disconnect() {}
    }
    vi.stubGlobal("ResizeObserver", PromptResizeObserver);
    vi.spyOn(HTMLTextAreaElement.prototype, "scrollHeight", "get").mockImplementation(() => scrollHeightValue);
    const nativeGetComputedStyle = window.getComputedStyle.bind(window);
    vi.spyOn(window, "getComputedStyle").mockImplementation((element) => {
      const style = nativeGetComputedStyle(element);
      if (element instanceof HTMLTextAreaElement && element.classList.contains("inline-request-other")) {
        return new Proxy(style, {
          get(target, prop, receiver) {
            if (prop === "maxHeight") return maxHeightValue;
            if (prop === "lineHeight") return "19.5px";
            if (prop === "fontSize") return "13px";
            if (prop === "boxSizing") return "content-box";
            if (prop === "paddingTop" || prop === "paddingBottom" || prop === "borderTopWidth" || prop === "borderBottomWidth") return "0px";
            const value = Reflect.get(target, prop, receiver);
            return typeof value === "function" ? value.bind(target) : value;
          },
        });
      }
      return style;
    });

    const threeQuestions = [
      { id: "q1", header: "Q1", question: "First question?", isOther: true, options: [{ label: "Yes", description: "" }, { label: "No", description: "" }] },
      { id: "q2", header: "Q2", question: "Second question?", isOther: true, options: [{ label: "Read only", description: "" }, { label: "Edit", description: "" }] },
      { id: "q3", header: "Q3", question: "Third question?", isOther: true, options: [{ label: "Confirm", description: "" }, { label: "Skip", description: "" }] },
    ];
    useAppStore.setState({
      conversations: [
        { id: "conv-a", title: "A", updatedAt: "" },
        { id: "conv-b", title: "B", updatedAt: "" },
      ],
      conversationId: "conv-a",
      draft: "Keep composer A draft",
      composerDrafts: { "conv-a": "Keep composer A draft", "conv-b": "Keep composer B draft" },
    });
    useAppStore.getState().setAskUser({
      requestId: "req-plan-other",
      conversationId: "conv-a",
      question: "First question?",
      requestUserInput: { toolCallId: "tool-plan-other", isBlocking: true, questions: threeQuestions },
    });

    const view = render(<InlineAgentPrompt />);
    // Move to question 2.
    fireEvent.click(screen.getByRole("button", { name: "下一题" }));
    expect(screen.getByText("第 2 题，共 3 题")).toBeTruthy();

    const twoLines = "第一行：保持只读审计，保留所有已勾选记录。\n第二行：记录实际行为与验收标准，不改业务代码。";
    const otherInput = () => screen.getByRole("textbox", { name: "回答当前问题" }) as HTMLTextAreaElement;
    scrollHeightValue = 47;
    fireEvent.focus(otherInput());
    fireEvent.change(otherInput(), { target: { value: twoLines } });
    expect(otherInput().style.height).toBe("47px");
    expect(otherInput().style.overflowY).toBe("hidden");

    // Navigate back to Q1 and forward to Q2: height must still sync to 47px instead of resetting to 30px.
    fireEvent.click(screen.getByRole("button", { name: "上一题" }));
    expect(screen.getByText("第 1 题，共 3 题")).toBeTruthy();
    scrollHeightValue = 30;
    fireEvent.click(screen.getByRole("button", { name: "下一题" }));
    // Simulate Q2 multiline scrollHeight being present on question switch.
    scrollHeightValue = 47;
    act(() => { resizeCallback?.([] as never, {} as never); });
    expect(otherInput().value).toBe(twoLines);
    expect(otherInput().style.height).toBe("47px");

    // Simulate A -> B -> A remount/draft restore with immediate multiline layout height.
    act(() => useAppStore.setState({ conversationId: "conv-b" }));
    view.rerender(<InlineAgentPrompt />);
    expect(screen.queryByRole("textbox", { name: "回答当前问题" })).toBeNull();
    scrollHeightValue = 47;
    act(() => useAppStore.setState({ conversationId: "conv-a" }));
    view.rerender(<InlineAgentPrompt />);
    expect(otherInput().value).toBe(twoLines);
    expect(otherInput().style.height).toBe("47px");

    // Resize to narrow viewport wrapping and overflowing 25dvh cap -> floors down to integer lines (8 * 19.5 = 156px at 170px cap; 9 * 19.5 = 175.5px at 188px cap).
    scrollHeightValue = 390;
    maxHeightValue = "170px";
    act(() => { resizeCallback?.([] as never, {} as never); });
    expect(otherInput().style.height).toBe("156px");
    expect(otherInput().style.overflowY).toBe("auto");
    maxHeightValue = "188px";
    act(() => { resizeCallback?.([] as never, {} as never); });
    expect(otherInput().style.height).toBe("175.5px");
    expect(otherInput().style.overflowY).toBe("auto");

    // Shortening back to two lines restores exact content height and hides scrollbar.
    scrollHeightValue = 39;
    fireEvent.change(otherInput(), { target: { value: "两行短文本\n第二行" } });
    expect(otherInput().style.height).toBe("39px");
    expect(otherInput().style.overflowY).toBe("hidden");

    // Restore original two lines and verify Enter advance + Shift+Enter newline + single control_response.
    scrollHeightValue = 47;
    fireEvent.change(otherInput(), { target: { value: twoLines } });
    expect(otherInput().style.height).toBe("47px");
    expect(fireEvent.keyDown(otherInput(), { key: "Enter", shiftKey: true })).toBe(true);
    expect(screen.getByText("第 2 题，共 3 题")).toBeTruthy();
    expect(fireEvent.keyDown(otherInput(), { key: "Enter", isComposing: false })).toBe(false);
    expect(screen.getByText("第 3 题，共 3 题")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "跳过" }));
    await waitFor(() => expect(mocks.sendPromptResponseCommand).toHaveBeenCalledTimes(1));
    expect(mocks.sendPromptResponseCommand).toHaveBeenCalledWith(expect.objectContaining({
      type: "control_response",
      response: expect.objectContaining({
        subtype: "success",
        response: expect.objectContaining({
          answers: expect.objectContaining({
            q2: { answers: [twoLines] },
          }),
        }),
      }),
    }));
  });

  it("hides session-wide Allow all edits in DiffApprovalCard under strict_auto_review or restricted available_decisions", async () => {
    const { handleControlEvent } = await import("./control-events");
    useAppStore.setState({ conversationId: "conv-diff-policy", pendingDiffReview: null, diffReviewQueue: [] });

    // Strict auto review hides "允许所有编辑"
    handleControlEvent({
      type: "control_request",
      conversation_id: "conv-diff-policy",
      request_id: "diff-strict-1",
      request: {
        subtype: "diff_review",
        tool_name: "edit_file",
        file_path: "src/app.ts",
        diff: "@@ -1 +1 @@\n-a\n+b",
        strict_auto_review: true,
      },
    } as never);
    const view = render(<InlineAgentPrompt />);
    expect(screen.getByRole("button", { name: "允许文件更改" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "选择允许范围" })).toBeNull();

    // Restricted available_decisions (no acceptForSession) also hides scope menu ("允许所有编辑")
    act(() => {
      useAppStore.setState({ pendingDiffReview: null, diffReviewQueue: [] });
      handleControlEvent({
        type: "control_request",
        conversation_id: "conv-diff-policy",
        request_id: "diff-restricted-2",
        request: {
          subtype: "diff_review",
          tool_name: "edit_file",
          file_path: "src/app.ts",
          diff: "@@ -1 +1 @@\n-a\n+b",
          available_decisions: ["approved", "denied"],
        },
      } as never);
    });
    view.rerender(<InlineAgentPrompt />);
    expect(screen.queryByRole("button", { name: "选择允许范围" })).toBeNull();

    // Normal diff_review without restrictions shows scope menu with "允许所有编辑"
    act(() => {
      useAppStore.setState({ pendingDiffReview: null, diffReviewQueue: [] });
      handleControlEvent({
        type: "control_request",
        conversation_id: "conv-diff-policy",
        request_id: "diff-normal-3",
        request: {
          subtype: "diff_review",
          tool_name: "edit_file",
          file_path: "src/app.ts",
          diff: "@@ -1 +1 @@\n-a\n+b",
        },
      } as never);
    });
    view.rerender(<InlineAgentPrompt />);
    const scopeTrigger = screen.getByRole("button", { name: "选择允许范围" });
    fireEvent.click(scopeTrigger);
    expect(screen.getByRole("menuitem", { name: "允许所有编辑" })).toBeTruthy();
  });

  it("FE-01 & W10UX-11: Allow all edits sends remember_for_session=true, hides under requires_human_approval/is_retry, and focuses queued cards on inline-prompt:focus", async () => {
    const { handleControlEvent } = await import("./control-events");
    useAppStore.setState({ conversationId: "conv-fe01", pendingDiffReview: null, diffReviewQueue: [], pendingApproval: null, approvalQueue: [] });

    // requires_human_approval=true hides session-wide Allow all edits
    handleControlEvent({
      type: "control_request",
      conversation_id: "conv-fe01",
      request_id: "diff-human-1",
      request: {
        subtype: "diff_review",
        tool_name: "edit_file",
        diff: "@@ -1 +1 @@\n-a\n+b",
        requires_human_approval: true,
      },
    } as never);
    const view = render(<InlineAgentPrompt />);
    expect(screen.queryByRole("button", { name: "选择允许范围" })).toBeNull();

    // is_retry=true also hides session-wide Allow all edits
    act(() => {
      useAppStore.setState({ pendingDiffReview: null, diffReviewQueue: [] });
      handleControlEvent({
        type: "control_request",
        conversation_id: "conv-fe01",
        request_id: "diff-retry-2",
        request: {
          subtype: "diff_review",
          tool_name: "edit_file",
          diff: "@@ -1 +1 @@\n-a\n+b",
          is_retry: true,
        },
      } as never);
    });
    view.rerender(<InlineAgentPrompt />);
    expect(screen.queryByRole("button", { name: "选择允许范围" })).toBeNull();

    // Eligible diff review -> clicking Allow all edits sends control_response with remember_for_session: true and request_digest
    act(() => {
      useAppStore.setState({ pendingDiffReview: null, diffReviewQueue: [] });
      handleControlEvent({
        type: "control_request",
        conversation_id: "conv-fe01",
        turn_id: "turn-fe01",
        request_id: "diff-session-3",
        request: {
          subtype: "diff_review",
          tool_name: "edit_file",
          diff: "@@ -1 +1 @@\n-old\n+new",
          request_digest: "digest-diff-3",
        },
      } as never);
    });
    view.rerender(<LanguageProvider locale="en-US"><InlineAgentPrompt /></LanguageProvider>);
    fireEvent.click(screen.getByRole("button", { name: "Choose approval scope" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Allow all edits" }));
    await waitFor(() => expect(mocks.sendPromptResponseCommand).toHaveBeenCalledWith({
      type: "control_response",
      request_id: "diff-session-3",
      conversation_id: "conv-fe01",
      turn_id: "turn-fe01",
      response: {
        subtype: "success",
        response: {
          action: "approve",
          remember_for_session: true,
          request_digest: "digest-diff-3",
        },
      },
    }));

    // W10UX-11: inline-prompt:focus promotes and scrolls/focuses a queued approval card by requestId
    const scrollIntoView = vi.fn();
    Element.prototype.scrollIntoView = scrollIntoView;
    act(() => {
      useAppStore.setState({
        pendingApproval: { requestId: "appr-first", conversationId: "conv-fe01", toolName: "read_file", args: { path: "a.ts" } },
        approvalQueue: [{ requestId: "appr-queued-target", conversationId: "conv-fe01", toolName: "run_command", args: { command: "echo hi" } }],
      });
    });
    view.rerender(<InlineAgentPrompt />);
    act(() => {
      window.dispatchEvent(new CustomEvent("inline-prompt:focus", {
        detail: { conversationId: "conv-fe01", requestId: "appr-queued-target" },
      }));
    });
    await waitFor(() => expect(document.querySelector('[data-request-id="appr-queued-target"]')).toBeTruthy());
    expect(scrollIntoView).toHaveBeenCalled();
  });

  it("W10UX-12: switches between concurrent pending approvals via 1/N navigator and clickable queue pills", async () => {
    useAppStore.setState({
      pendingApproval: {
        requestId: "appr-1",
        conversationId: "conv-inline",
        toolName: "read_file",
        args: { path: "src/first.ts" },
      },
      approvalQueue: [
        {
          requestId: "appr-2",
          conversationId: "conv-inline",
          toolName: "run_command",
          args: { command: "npm test" },
        },
        {
          requestId: "appr-3",
          conversationId: "conv-inline",
          toolName: "write_file",
          args: { path: "src/third.ts" },
        },
      ],
    });

    render(<InlineAgentPrompt />);

    expect(screen.getByTestId("inline-approval-queue-counter").textContent).toBe("1 / 3");
    expect(document.querySelector('[data-request-id="appr-1"]')).toBeTruthy();

    // Navigate to next item using switcher
    fireEvent.click(screen.getByRole("button", { name: "下一项待审批" }));
    expect(screen.getByTestId("inline-approval-queue-counter").textContent).toBe("2 / 3");
    expect(document.querySelector('[data-request-id="appr-2"]')).toBeTruthy();

    // Jump directly to 3rd queued approval via clickable queue pill
    fireEvent.click(screen.getByRole("button", { name: /切换审阅待审批项：.*third\.ts/ }));
    expect(screen.getByTestId("inline-approval-queue-counter").textContent).toBe("3 / 3");
    expect(document.querySelector('[data-request-id="appr-3"]')).toBeTruthy();

    // Approve the switched item directly -> submits control_response for appr-3
    fireEvent.click(screen.getByRole("button", { name: "允许使用工具" }));
    await waitFor(() => expect(mocks.sendPromptResponseCommand).toHaveBeenCalledWith(expect.objectContaining({
      type: "control_response",
      request_id: "appr-3",
      response: { subtype: "success", response: { action: "approve" } },
    })));
  });
});
