/* @vitest-environment jsdom */
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { Profiler } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ChatTurn } from "./ChatTurn";
import { handleChatStreamEvent } from "../chat-stream-events";
import { handleRuntimeEvent } from "../runtime-events";
import { projectMessagesToTurns } from "../chat-surface-state";
import { clearLocallyInterruptedTurnsForTests, markTurnLocallyInterrupted } from "../local-interrupted-turns";
import { hydrateMessages } from "../transcript-hydration";
import { releaseConversationReadingState } from "../transcript-reading-state";
import { TranscriptSearchContext } from "../TranscriptSearchContext";
import { useAppStore } from "../../stores";
import type { ServerEvent } from "../../protocol/events";
import type { StreamBuffer } from "../../lib/stream-buffer";
import { createStreamBuffer } from "../../lib/stream-buffer";
import type { ToolCallRecord } from "../../lib/tool-call-reducer";

vi.hoisted(() => Object.defineProperty(globalThis, "matchMedia", { configurable:true, value:() => ({matches:false,addEventListener(){},removeEventListener(){}}) }));
vi.mock("../../protocol/ws-outbox", () => ({ sendClientCommand:vi.fn() }));
vi.mock("../../overlays/ToastContainer", () => ({ pushToast:vi.fn() }));

const buffer = (): StreamBuffer => ({push:vi.fn(),flush:vi.fn(),destroy:vi.fn()});
const handlers = {textStreamBuffer:buffer(),thinkingStreamBuffer:buffer()};
const handle = (event: Record<string, unknown>) => handleChatStreamEvent(event as ServerEvent,"lifecycle",handlers);
const turn = () => projectMessagesToTurns(useAppStore.getState().messages,useAppStore.getState().isStreaming)[0];
const complete = () => handle({type:"item.completed",conversation_id:"lifecycle",message_id:"assistant",turn_id:"actual-turn",
  item:{id:"model-final",type:"agent_message",text:"完成验证。",source:"model_final",status:"completed"},finish_reason:"stop"});
const done = () => handle({type:"done",conversation_id:"lifecycle",message_id:"assistant",turn_id:"actual-turn",status:"completed",usage:{}});
// A later assistant item closes the semantic tool segment while the turn is
// still running. Standalone-leaf reading is independent of active-group reading.
const closeToolSegment = () => handle({type:"item.completed",conversation_id:"lifecycle",message_id:"assistant",turn_id:"actual-turn",
  item:{id:"post-tool",type:"agent_message",text:"继续核对实际结果。",source:"commentary",status:"completed"}});
const replaceTool = (record: ToolCallRecord) => useAppStore.setState((state) => ({ messages: state.messages.map((message) => message.role === "assistant"
  ? { ...message, blocks: message.blocks?.map((block) => block.type === "tool_call" ? { ...block, record } : block) } : message) }));
const rawTool = (kind: "exec" | "mcp"): ToolCallRecord => ({ id:"read", name:kind === "exec" ? "run_command" : "catalog_lookup",
  args:kind === "exec" ? { command:"printf 'first'" } : { query:"actual catalog" },
  activityKind:kind === "exec" ? "commandExecution" : "mcpToolCall", resultKind:kind === "exec" ? "command" : "mcp",
  status:"success", startedAt:3, finishedAt:4, stdoutPreview:kind === "exec" ? "Protected raw output" : undefined,
  outputPreview:kind === "mcp" ? "Protected MCP output" : undefined, exitCode:kind === "exec" ? 0 : undefined });

beforeEach(() => {
  releaseConversationReadingState("lifecycle");
  useAppStore.setState({conversationId:"lifecycle",pendingConversationSwitchId:null,isStreaming:true,
  conversationStreaming:{lifecycle:true},conversationMessages:{},sideChats:{},draft:"保留的草稿",viewMode:"normal",messages:[
    {id:"user",role:"user",content:"父任务指派：检查渲染",timestamp:1},
    {id:"assistant",role:"assistant",content:"",timestamp:2,isStreaming:true,turnId:"actual-turn",blocks:[
      {type:"text",itemId:"commentary",content:"我会先查询来源并核对日期。",source:"commentary",status:"completed",isStreaming:false},
      {type:"tool_call",record:{id:"read",name:"read_file",args:{file_path:"README.md"},status:"success",startedAt:3,finishedAt:4}},
    ]},
  ]});
});
afterEach(() => {
  cleanup();
  clearLocallyInterruptedTurnsForTests();
});

describe("real item/terminal disclosure and child roles", () => {
  it("retains the live code DOM from a pending item through authoritative completion and done", () => {
    const text = createStreamBuffer((chunk, owner, itemId, metadata, messageId) =>
      useAppStore.getState().appendAgentMessageDelta(itemId!, chunk, owner, messageId, metadata?.source));
    const emit = (event: Record<string, unknown>) => {
      handleChatStreamEvent({ conversation_id: "lifecycle", message_id: "assistant", turn_id: "actual-turn", ...event } as ServerEvent,
        "lifecycle", { ...handlers, textStreamBuffer: text });
      text.flush();
    };
    emit({ type: "item.started", item: { id: "live-code", type: "agent_message", source: "pending" } });
    const code = Array.from({ length: 130 }, (_, index) => `const item${index} = ${index};`).join("\n");
    const source = `Introduction\n\n\`\`\`typescript\n${code}`;
    emit({ type: "agent_message.delta", item_id: "live-code", source: "pending", delta: source });
    const view = render(<ChatTurn turn={turn()} conversationId="lifecycle" />);
    const frame = view.container.querySelector(".code-block-wrapper");
    const pre = view.container.querySelector("pre");
    const groups = [...view.container.querySelectorAll<HTMLElement>(".code-line-group")];
    expect(groups).toHaveLength(3);
    groups[0].dataset.measured = "true";
    groups[0].style.setProperty("--markdown-block-height", "1408px");
    expect(turn().finalAnswerCell).toBeNull();
    expect(screen.queryByRole("button", { name: "复制回复" })).toBeNull();
    expect(screen.getByLabelText("Agent 处理进度").getAttribute("data-active")).toBe("true");
    expect(view.container.querySelectorAll(".md-body")).toHaveLength(2); // earlier commentary and live text

    emit({ type: "agent_message.delta", item_id: "live-code", source: "pending", delta: "\n```\n\nConclusion" });
    view.rerender(<ChatTurn turn={turn()} conversationId="lifecycle" />);
    expect(view.container.querySelector("pre")).toBe(pre);
    emit({ type: "item.completed", item: { id: "live-code", type: "agent_message", source: "model_final",
      text: `${source}\n\`\`\`\n\nConclusion`, status: "completed" }, finish_reason: "stop" });
    view.rerender(<ChatTurn turn={turn()} conversationId="lifecycle" />);
    expect(view.container.querySelector(".code-block-wrapper")).toBe(frame);
    expect(view.container.querySelector("pre")).toBe(pre);
    expect([...view.container.querySelectorAll(".code-line-group")]).toEqual(groups);
    expect(groups[0].style.getPropertyValue("--markdown-block-height")).toBe("1408px");
    expect(screen.getByRole("button", { name: "复制回复" })).toBeTruthy();
    expect(screen.getByLabelText("Agent 处理进度").getAttribute("data-collapsed")).toBe("true");
    done();
    view.rerender(<ChatTurn turn={turn()} conversationId="lifecycle" />);
    expect(view.container.querySelector("pre")).toBe(pre);
    expect(view.container.querySelector(".code-block-wrapper")?.getAttribute("data-markdown-copy-text")).toBe(code);
    expect(useAppStore.getState().draft).toBe("保留的草稿");
    text.destroy();
  });

  it.each(["commentary", "cancelled"])("keeps a provisional item as real process evidence when classified %s", source => {
    useAppStore.getState().startAgentMessage("provisional", "lifecycle", "assistant", "pending");
    useAppStore.getState().appendAgentMessageDelta("provisional", "我先检查相关文件。", "lifecycle", "assistant", "pending");
    const view = render(<ChatTurn turn={turn()} conversationId="lifecycle" />);
    expect(screen.getByText("我先检查相关文件。")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "复制回复" })).toBeNull();
    handle({ type: "item.completed", conversation_id: "lifecycle", message_id: "assistant", turn_id: "actual-turn",
      item: { id: "provisional", type: "agent_message", text: "我先检查相关文件。", source,
        status: source === "cancelled" ? "cancelled" : "completed" } });
    view.rerender(<ChatTurn turn={turn()} conversationId="lifecycle" />);
    expect(within(screen.getByLabelText("Agent 处理进度")).getByText("我先检查相关文件。")).toBeTruthy();
    expect(view.container.querySelector('[data-zone="reply"]')).toBeNull();
    expect(turn().finalAnswerCell).toBeNull();
  });

  it("folds work in the first committed paint containing the completed answer", () => {
    const committedDisclosure: string[] = [];
    const captureCommit = () => {
      if (screen.queryByText("完成验证。")) {
        committedDisclosure.push(screen.getByLabelText("Agent 处理进度").getAttribute("data-collapsed")!);
      }
    };
    const {rerender}=render(<Profiler id="actual-disclosure-commit" onRender={captureCommit}><ChatTurn turn={turn()} /></Profiler>);
    complete();
    rerender(<Profiler id="actual-disclosure-commit" onRender={captureCommit}><ChatTurn turn={turn()} /></Profiler>);
    expect(committedDisclosure.length).toBeGreaterThan(0);
    expect(committedDisclosure.every((value) => value === "true")).toBe(true);
    done();
    rerender(<Profiler id="actual-disclosure-commit" onRender={captureCommit}><ChatTurn turn={turn()} /></Profiler>);
    expect(screen.getByLabelText("Agent 处理进度").getAttribute("data-collapsed")).toBe("true");
  });
  it.each([false,true])("collapses work on committed model_final before done in transcript=%s and stays collapsed after done", (child) => {
    const {container,rerender}=render(<ChatTurn turn={turn()} isTranscriptMode={child} />);
    expect(screen.getByText("我会先查询来源并核对日期。")).toBeTruthy();
    complete();
    expect(useAppStore.getState().isStreaming).toBe(true);
    rerender(<ChatTurn turn={turn()} isTranscriptMode={child} />);
    expect(screen.getByText("完成验证。")).toBeTruthy();
    expect(screen.getByRole("button",{name:"展开处理步骤"}).getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByText("我会先查询来源并核对日期。")).toBeNull();
    expect(container.querySelector('.agent-loop-process-summary-wrap')?.getAttribute("data-position")).toBe("top");
    done();rerender(<ChatTurn turn={turn()} isTranscriptMode={child} />);
    expect(screen.getByRole("button",{name:"展开处理步骤"}).getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(screen.getByRole("button",{name:"展开处理步骤"}));
    expect(screen.getByText("我会先查询来源并核对日期。")).toBeTruthy();
    expect(useAppStore.getState().draft).toBe("保留的草稿");
  });

  it("folds after ordinary scrolling and preserves an explicit expansion across terminal delivery", () => {
    const {rerender}=render(<ChatTurn turn={turn()} />);
    fireEvent.wheel(screen.getByLabelText("Agent 处理进度"),{deltaY:-120});
    complete();rerender(<ChatTurn turn={turn()} />);
    expect(screen.getByRole("button",{name:"展开处理步骤"})).toBeTruthy();
    fireEvent.click(screen.getByRole("button",{name:"展开处理步骤"}));
    expect(screen.getByText("我会先查询来源并核对日期。")).toBeTruthy();
    done();rerender(<ChatTurn turn={turn()} />);
    expect(screen.getByRole("button",{name:"收起处理步骤"})).toBeTruthy();
    expect(useAppStore.getState().draft).toBe("保留的草稿");
  });

  it.each([false,true])("retains opened tool details when the completed parent is reopened and manually folded, transcript=%s", (child) => {
    useAppStore.setState((state) => ({ messages: state.messages.map((message) => message.role === "assistant" ? { ...message,
      blocks: message.blocks?.map((block) => block.type === "tool_call" ? { ...block, record: { ...block.record, outputPreview: "Actual file contents" } } : block) } : message) }));
    closeToolSegment();
    const {container,rerender}=render(<ChatTurn turn={turn()} conversationId="lifecycle" isTranscriptMode={child} />);
    expect(container.querySelector(".agent-loop-timeline-group-work")).toBeNull();
    fireEvent.click(screen.getByRole("button",{name:"展开活动详情"}));
    expect(screen.getByText("Actual file contents")).toBeTruthy();
    complete();rerender(<ChatTurn turn={turn()} conversationId="lifecycle" isTranscriptMode={child} />);
    expect(screen.getByRole("button", { name:"收起处理步骤" }).getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByText("Actual file contents")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name:"收起处理步骤" }));
    expect(screen.getByRole("button", { name:"展开处理步骤" }).getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByText("Actual file contents")).toBeNull();
    expect(screen.getByText("完成验证。")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name:"展开处理步骤" }));
    expect(screen.getByRole("button", { name:"收起处理步骤" })).toBeTruthy();
    expect(screen.getByText("我会先查询来源并核对日期。")).toBeTruthy();
    expect(screen.getByText("Actual file contents")).toBeTruthy();
    expect(screen.getByText("完成验证。")).toBeTruthy();
    done();rerender(<ChatTurn turn={turn()} conversationId="lifecycle" isTranscriptMode={child} />);
    expect(screen.getByRole("button",{name:"收起处理步骤"})).toBeTruthy();
    expect(screen.getByText("我会先查询来源并核对日期。")).toBeTruthy();
    expect(screen.getByText("Actual file contents")).toBeTruthy();
    expect(screen.getByText("完成验证。")).toBeTruthy();
    fireEvent.click(screen.getByRole("button",{name:"收起处理步骤"}));
    expect(screen.getByRole("button",{name:"展开处理步骤"})).toBeTruthy();
    expect(screen.queryByText("我会先查询来源并核对日期。")).toBeNull();
    expect(screen.queryByText("Actual file contents")).toBeNull();
    expect(screen.getByText("完成验证。")).toBeTruthy();
    fireEvent.click(screen.getByRole("button",{name:"展开处理步骤"}));
    expect(screen.getByRole("button",{name:"收起活动详情"}).getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByText("我会先查询来源并核对日期。")).toBeTruthy();
    expect(screen.getByText("Actual file contents")).toBeTruthy();
    expect(screen.getByText("完成验证。")).toBeTruthy();
  });

  it.each([false,true])("keeps an opened work group's reading choice visible through completion and manual folding, transcript=%s", (child) => {
    useAppStore.setState((state) => ({ messages: state.messages.map((message) => message.role === "assistant" ? { ...message,
      blocks: [...message.blocks!, { type: "tool_call", record: { id: "read-two", name: "read_file", args: { file_path: "second.md" },
        status: "success", startedAt: 4, finishedAt: 5, outputPreview: "Second file contents" } }] } : message) }));
    const {rerender}=render(<ChatTurn turn={turn()} conversationId="lifecycle" isTranscriptMode={child} />);
    const completedGroup = screen.getByRole("button", { name: "正在读取 second.md" });
    expect(completedGroup.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(completedGroup);
    expect(completedGroup.getAttribute("aria-expanded")).toBe("true");
    complete();rerender(<ChatTurn turn={turn()} conversationId="lifecycle" isTranscriptMode={child} />);
    expect(screen.getByRole("button", { name: "收起处理步骤" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "已读取文件" }).getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByText("second.md")).toBeTruthy();
    expect(screen.getByText("完成验证。")).toBeTruthy();
    done();rerender(<ChatTurn turn={turn()} conversationId="lifecycle" isTranscriptMode={child} />);
    expect(screen.getByRole("button", { name: "收起处理步骤" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "已读取文件" }).getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByText("second.md")).toBeTruthy();
    expect(screen.getByText("完成验证。")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "收起处理步骤" }));
    expect(screen.getByRole("button", { name: "展开处理步骤" })).toBeTruthy();
    expect(screen.queryByText("second.md")).toBeNull();
    expect(screen.getByText("完成验证。")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "展开处理步骤" }));
    expect(screen.getByRole("button", { name: "已读取文件" }).getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByText("second.md")).toBeTruthy();
    expect(screen.getByText("完成验证。")).toBeTruthy();
  });

  it.each([
    ["exec",false,false], ["exec",false,true], ["exec",true,false], ["exec",true,true],
    ["mcp",false,false], ["mcp",false,true], ["mcp",true,false], ["mcp",true,true],
  ] as const)("protects explicit raw %s reading only on open, transcript=%s closeDetail=%s", (kind, child, closeDetail) => {
    replaceTool(rawTool(kind));
    if (kind === "exec") closeToolSegment();
    const first = render(<ChatTurn turn={turn()} conversationId="lifecycle" isTranscriptMode={child} />);
    expect(first.container.querySelector(".agent-loop-timeline-group-work")).toBeNull();
    const detail = () => kind === "exec" ? first.container.querySelector<HTMLButtonElement>(".exec-cell-header-button")!
      : first.container.querySelector<HTMLButtonElement>(".activity-cell-main-button")!;
    fireEvent.click(detail());
    if (closeDetail) fireEvent.click(detail());
    complete();first.rerender(<ChatTurn turn={turn()} conversationId="lifecycle" isTranscriptMode={child} />);
    expect(screen.getByRole("button", { name:"收起处理步骤" })).toBeTruthy();
    expect(detail().getAttribute("aria-expanded")).toBe(String(!closeDetail));
    done();first.rerender(<ChatTurn turn={turn()} conversationId="lifecycle" isTranscriptMode={child} />);
    first.unmount();
    render(<ChatTurn turn={turn()} conversationId="lifecycle" isTranscriptMode={child} />);
    expect(screen.getByRole("button", { name:"收起处理步骤" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name:"收起处理步骤" }));
    expect(screen.getByRole("button", { name:"展开处理步骤" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name:"展开处理步骤" }));
    const restored = document.querySelector(kind === "exec" ? ".exec-cell-header-button" : ".activity-cell-main-button");
    expect(restored?.getAttribute("aria-expanded")).toBe(String(!closeDetail));
  });

  it.each([false,true])("retains opened generic evidence when the completed parent is reopened regardless of the tool name, transcript=%s", (child) => {
    replaceTool({ id:"read", name:"mcp__pretend__lookup", activityKind:"genericTool", resultKind:"generic", args:{},
      status:"success", startedAt:3, finishedAt:4, outputPreview:"Ordinary generic evidence" });
    const {rerender}=render(<ChatTurn turn={turn()} conversationId="lifecycle" isTranscriptMode={child} />);
    fireEvent.click(screen.getByRole("button", { name:"展开活动详情" }));
    expect(screen.getByText("Ordinary generic evidence")).toBeTruthy();
    complete();rerender(<ChatTurn turn={turn()} conversationId="lifecycle" isTranscriptMode={child} />);
    expect(screen.getByRole("button", { name:"收起处理步骤" }).getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByText("Ordinary generic evidence")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name:"收起处理步骤" }));
    expect(screen.getByRole("button", { name:"展开处理步骤" }).getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByText("Ordinary generic evidence")).toBeNull();
    expect(screen.getByText("完成验证。")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name:"展开处理步骤" }));
    expect(screen.getByRole("button", { name:"收起处理步骤" })).toBeTruthy();
    expect(screen.getByText("我会先查询来源并核对日期。")).toBeTruthy();
    expect(screen.getByText("Ordinary generic evidence")).toBeTruthy();
    expect(screen.getByText("完成验证。")).toBeTruthy();
    done();rerender(<ChatTurn turn={turn()} conversationId="lifecycle" isTranscriptMode={child} />);
    expect(screen.getByRole("button", { name:"收起处理步骤" })).toBeTruthy();
    expect(screen.getByText("Ordinary generic evidence")).toBeTruthy();
    expect(screen.getByText("完成验证。")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name:"收起处理步骤" }));
    expect(screen.getByRole("button", { name:"展开处理步骤" })).toBeTruthy();
    expect(screen.queryByText("Ordinary generic evidence")).toBeNull();
    expect(screen.getByText("完成验证。")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name:"展开处理步骤" }));
    expect(screen.getByRole("button", { name:"收起活动详情" }).getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByText("Ordinary generic evidence")).toBeTruthy();
    expect(screen.getByText("完成验证。")).toBeTruthy();
  });

  it("protects only the last raw-read turn in its conversation and gives the parent toggle priority", () => {
    replaceTool(rawTool("exec"));
    closeToolSegment();
    const runningFirst = turn();
    const view = render(<ChatTurn turn={runningFirst} conversationId="lifecycle" />);
    fireEvent.click(view.container.querySelector(".exec-cell-header-button")!);
    complete();
    const settledFirst = turn();
    const runningSecond = { ...runningFirst, id:"assistant-next", committedCells:runningFirst.committedCells.map(cell => cell.kind === "exec"
      ? { ...cell, id:"second-exec", command:"printf 'second'" } : { ...cell, id:`second-${cell.id}` }) };
    const pair = (second = runningSecond) => <><ChatTurn key="first" turn={settledFirst} conversationId="lifecycle" />
      <ChatTurn key="second" turn={second} conversationId="lifecycle" /></>;
    view.rerender(pair());
    const first = () => view.container.querySelector<HTMLElement>('[data-message-id="assistant"]')!;
    const second = () => view.container.querySelector<HTMLElement>('[data-message-id="assistant-next"]')!;
    expect(within(first()).getByLabelText("Agent 处理进度").getAttribute("data-collapsed")).toBe("false");
    fireEvent.click(second().querySelector(".exec-cell-header-button")!);
    expect(within(first()).getByLabelText("Agent 处理进度").getAttribute("data-collapsed")).toBe("true");
    const settledSecond = { ...runningSecond, status:"completed" as const, finalAnswerCell:settledFirst.finalAnswerCell };
    view.rerender(pair(settledSecond));
    expect(within(second()).getByRole("button", { name:"收起处理步骤" })).toBeTruthy();
    fireEvent.click(within(second()).getByRole("button", { name:"收起处理步骤" }));
    view.rerender(pair(settledSecond));
    expect(within(second()).getByLabelText("Agent 处理进度").getAttribute("data-collapsed")).toBe("true");
  });

  it.each([false,true])("keeps the parent's explicit live toggle across completion, transcript=%s", (child) => {
    const {rerender}=render(<ChatTurn turn={turn()} conversationId="lifecycle" isTranscriptMode={child} allowCollapseBeforeFinal />);
    fireEvent.click(screen.getByRole("button", { name:"收起处理步骤" }));
    fireEvent.click(screen.getByRole("button", { name:"展开处理步骤" }));
    complete();rerender(<ChatTurn turn={turn()} conversationId="lifecycle" isTranscriptMode={child} allowCollapseBeforeFinal />);
    expect(screen.getByRole("button", { name:"收起处理步骤" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name:"收起处理步骤" }));
    done();rerender(<ChatTurn turn={turn()} conversationId="lifecycle" isTranscriptMode={child} allowCollapseBeforeFinal />);
    expect(screen.getByRole("button", { name:"展开处理步骤" })).toBeTruthy();
  });

  it("folds a child work record when its complete final item arrives", () => {
    const {rerender}=render(<ChatTurn turn={turn()} isTranscriptMode />);
    complete();rerender(<ChatTurn turn={turn()} isTranscriptMode />);
    expect(screen.queryByText("我会先查询来源并核对日期。")).toBeNull();
    expect(screen.getByText("完成验证。")).toBeTruthy();
    fireEvent.click(screen.getByRole("button",{name:"展开处理步骤"}));
    done();rerender(<ChatTurn turn={turn()} isTranscriptMode />);
    expect(screen.getByText("我会先查询来源并核对日期。")).toBeTruthy();
    expect(screen.getByRole("button",{name:"收起处理步骤"})).toBeTruthy();
  });

  it.each([[false,false],[false,true],[true,false],[true,true]])("preserves independent detail reading and explicit parent folding across virtual remount, offscreen=%s transcript=%s", (offscreen, child) => {
    useAppStore.setState((state) => ({ messages: state.messages.map((message) => message.role === "assistant" ? { ...message,
      blocks: message.blocks?.map((block) => block.type === "tool_call" ? { ...block, record: { ...block.record, outputPreview: "Remounted details" } } : block) } : message) }));
    closeToolSegment();
    const first = render(<ChatTurn turn={turn()} conversationId="lifecycle" isTranscriptMode={child} />);
    expect(first.container.querySelector(".agent-loop-timeline-group-work")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name:"展开活动详情" }));
    expect(screen.getByText("Remounted details")).toBeTruthy();
    if (offscreen) first.unmount();
    complete();
    if (!offscreen) {
      first.rerender(<ChatTurn turn={turn()} conversationId="lifecycle" isTranscriptMode={child} />);
      expect(screen.getByRole("button", { name:"收起处理步骤" }).getAttribute("aria-expanded")).toBe("true");
      expect(screen.getByText("Remounted details")).toBeTruthy();
      expect(screen.getByText("完成验证。")).toBeTruthy();
      first.unmount();
    }
    const restored = render(<ChatTurn turn={turn()} conversationId="lifecycle" isTranscriptMode={child} />);
    expect(screen.getByRole("button", { name:"收起处理步骤" }).getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByText("Remounted details")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name:"收起处理步骤" }));
    expect(screen.getByRole("button", { name:"展开处理步骤" }).getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByText("Remounted details")).toBeNull();
    expect(screen.getByText("完成验证。")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name:"展开处理步骤" }));
    expect(screen.getByRole("button", { name:"收起活动详情" }).getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByText("我会先查询来源并核对日期。")).toBeTruthy();
    expect(screen.getByText("Remounted details")).toBeTruthy();
    expect(screen.getByText("完成验证。")).toBeTruthy();
    restored.unmount();
    done();
    const settled = render(<ChatTurn turn={turn()} conversationId="lifecycle" isTranscriptMode={child} />);
    expect(screen.getByRole("button", { name:"收起处理步骤" })).toBeTruthy();
    expect(screen.getByText("Remounted details")).toBeTruthy();
    expect(screen.getByText("完成验证。")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name:"收起处理步骤" }));
    expect(screen.getByRole("button", { name:"展开处理步骤" })).toBeTruthy();
    expect(screen.queryByText("Remounted details")).toBeNull();
    expect(screen.getByText("完成验证。")).toBeTruthy();
    settled.unmount();
    render(<ChatTurn turn={turn()} conversationId="lifecycle" isTranscriptMode={child} />);
    expect(screen.getByRole("button", { name:"展开处理步骤" })).toBeTruthy();
    expect(screen.queryByText("Remounted details")).toBeNull();
    expect(screen.getByText("完成验证。")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name:"展开处理步骤" }));
    expect(screen.getByRole("button", { name:"收起活动详情" }).getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByText("我会先查询来源并核对日期。")).toBeTruthy();
    expect(screen.getByText("Remounted details")).toBeTruthy();
    expect(screen.getByText("完成验证。")).toBeTruthy();
  });

  it("revokes final qualification when the same provider item is reclassified as commentary", () => {
    const {rerender}=render(<ChatTurn turn={turn()} />);
    complete();rerender(<ChatTurn turn={turn()} />);
    expect(screen.getByRole("button",{name:"展开处理步骤"})).toBeTruthy();
    handle({type:"item.completed",conversation_id:"lifecycle",message_id:"assistant",turn_id:"actual-turn",
      item:{id:"model-final",type:"agent_message",text:"继续模型采样。",source:"commentary",status:"completed"}});
    rerender(<ChatTurn turn={turn()} />);
    expect(screen.getByText("我会先查询来源并核对日期。")).toBeTruthy();
    expect(turn().finalAnswerCell).toBeNull();
    complete();rerender(<ChatTurn turn={turn()} />);
    expect(screen.getByRole("button",{name:"展开处理步骤"})).toBeTruthy();
  });

  it("does not render child dispatch as a human bubble or move assistant commentary into user role", () => {
    const {container}=render(<ChatTurn turn={turn()} isTranscriptMode />);
    expect(screen.queryByText("父任务指派：检查渲染")).toBeNull();
    expect(container.querySelector(".user-cell-wrap,.agent-loop-user-cell")).toBeNull();
    expect(screen.getByText("我会先查询来源并核对日期。")).toBeTruthy();
    expect(useAppStore.getState().messages[0].role).toBe("user");
    expect(useAppStore.getState().messages[1].role).toBe("assistant");
  });

  it("restores completed child history collapsed while keeping its real dispatch in the transcript data", () => {
    const messages=hydrateMessages([
      {id:"dispatch",role:"user",content:"真实父派遣指令",timestamp:1},
      {id:"child",role:"assistant",turn_id:"child-turn",content:"真实子任务结果",terminal_status:"completed",timestamp:2,blocks:[
        {type:"text",item_id:"commentary",content:"子任务说明",source:"commentary",status:"completed",is_streaming:false},
        {type:"text",item_id:"result",content:"真实子任务结果",source:"model_final",status:"completed",is_streaming:false},
      ]},
    ]);
    const {container}=render(<ChatTurn turn={projectMessagesToTurns(messages,false)[0]} isTranscriptMode />);
    expect(container.querySelector(".user-cell-wrap")).toBeNull();
    expect(screen.getByRole("button",{name:"展开处理步骤"})).toBeTruthy();
    expect(screen.getByText("真实子任务结果")).toBeTruthy();
    expect(screen.queryByText("子任务说明")).toBeNull();
    expect(messages[0].content).toBe("真实父派遣指令");
  });

  it.each(["normal","summary","verbose"] as const)("collapses the completed final item in %s mode before terminal delivery", (mode) => {
    useAppStore.setState({viewMode:mode});
    const {rerender}=render(<ChatTurn turn={turn()} />);
    complete();rerender(<ChatTurn turn={turn()} />);
    expect(screen.getByRole("button",{name:"展开处理步骤"})).toBeTruthy();
    done();rerender(<ChatTurn turn={turn()} />);
    expect(screen.getByRole("button",{name:"展开处理步骤"})).toBeTruthy();
  });

  it("keeps the completed boundary and the later manual choice when mode/default props change", () => {
    const {rerender}=render(<ChatTurn turn={turn()} />);
    complete();rerender(<ChatTurn turn={turn()} />);
    for (const mode of ["verbose", "summary", "normal"] as const) {
      useAppStore.setState({viewMode:mode});
      rerender(<ChatTurn turn={turn()} defaultProcessExpanded={false} />);
      rerender(<ChatTurn turn={turn()} defaultProcessExpanded />);
      expect(screen.getByRole("button", {name:"展开处理步骤"})).toBeTruthy();
    }
    fireEvent.click(screen.getByRole("button", {name:"展开处理步骤"}));
    done();
    for (const mode of ["summary", "verbose", "normal"] as const) {
      useAppStore.setState({viewMode:mode});
      rerender(<ChatTurn turn={turn()} defaultProcessExpanded={false} />);
      expect(screen.getByRole("button", {name:"收起处理步骤"})).toBeTruthy();
    }
  });

  it("temporarily exposes explicit search results without changing the completed disclosure choice", () => {
    useAppStore.setState((state) => ({ messages: state.messages.map((message) => message.role === "assistant" ? { ...message,
      blocks: message.blocks?.map((block) => block.type === "tool_call" ? { ...block, record: { ...block.record, outputPreview: "Searched tool details" } } : block) } : message) }));
    const {rerender}=render(<TranscriptSearchContext.Provider value><ChatTurn turn={turn()} conversationId="lifecycle" /></TranscriptSearchContext.Provider>);
    fireEvent.click(screen.getByRole("button", { name:"收起活动详情" }));
    complete();rerender(<TranscriptSearchContext.Provider value><ChatTurn turn={turn()} conversationId="lifecycle" /></TranscriptSearchContext.Provider>);
    expect(screen.getByText("我会先查询来源并核对日期。")).toBeTruthy();
    done();rerender(<TranscriptSearchContext.Provider value={false}><ChatTurn turn={turn()} conversationId="lifecycle" /></TranscriptSearchContext.Provider>);
    expect(screen.queryByText("我会先查询来源并核对日期。")).toBeNull();
    expect(screen.getByRole("button", {name:"展开处理步骤"})).toBeTruthy();
    fireEvent.click(screen.getByRole("button", {name:"展开处理步骤"}));
    expect(screen.getByText("Searched tool details")).toBeTruthy();
  });

  it.each(["partial","cancelled"] as const)("reopens automatically folded evidence when terminal status becomes %s", (status) => {
    const {rerender}=render(<ChatTurn turn={turn()} />);
    complete();rerender(<ChatTurn turn={turn()} />);
    expect(screen.queryByText("我会先查询来源并核对日期。")).toBeNull();
    handle({type:"done",conversation_id:"lifecycle",message_id:"assistant",turn_id:"actual-turn",status,reason:status,usage:{}});
    rerender(<ChatTurn turn={turn()} />);
    expect(screen.getByText("我会先查询来源并核对日期。")).toBeTruthy();
    expect(screen.getByLabelText("Agent 处理进度").getAttribute("data-collapsed")).toBe("false");
  });

  it.each(["failed","partial"] as const)("preserves an explicit collapse after %s and still lets the reader reopen", (status) => {
    const {rerender}=render(<ChatTurn turn={turn()} />);
    complete();rerender(<ChatTurn turn={turn()} />);
    fireEvent.click(screen.getByRole("button",{name:"展开处理步骤"}));
    fireEvent.click(screen.getByRole("button",{name:"收起处理步骤"}));
    handle({type:"done",conversation_id:"lifecycle",message_id:"assistant",turn_id:"actual-turn",status,reason:status,usage:{}});
    rerender(<ChatTurn turn={turn()} />);
    expect(screen.queryByText("我会先查询来源并核对日期。")).toBeNull();
    fireEvent.click(screen.getByRole("button",{name:"展开处理步骤"}));
    expect(screen.getByText("我会先查询来源并核对日期。")).toBeTruthy();
    expect(useAppStore.getState().draft).toBe("保留的草稿");
  });

  it.each([false, true])("keeps a final answer folded when the real failed terminal event arrives, child=%s", (child) => {
    const { rerender } = render(<ChatTurn turn={turn()} conversationId="lifecycle" isTranscriptMode={child} />);
    complete();
    rerender(<ChatTurn turn={turn()} conversationId="lifecycle" isTranscriptMode={child} />);
    expect(screen.queryByText("我会先查询来源并核对日期。")).toBeNull();
    handle({ type: "error", conversation_id: "lifecycle", message_id: "assistant", turn_id: "actual-turn",
      message: "HTTP 429: Provider failure after a final answer", error_type: "api", recoverable: true });
    handle({ type: "done", conversation_id: "lifecycle", message_id: "assistant", turn_id: "actual-turn", status: "failed",
      reason: "provider_error", duration_ms: 196, usage: {} });
    rerender(<ChatTurn turn={turn()} conversationId="lifecycle" isTranscriptMode={child} />);
    expect(screen.getByRole("button", { name: "展开处理步骤" })).toBeTruthy();
    expect(screen.queryByText("我会先查询来源并核对日期。")).toBeNull();
    expect(screen.getByText("完成验证。")).toBeTruthy();
    expect(screen.getByText("用时 0秒")).toBeTruthy();
    expect(screen.getByRole("alert").textContent).toContain("HTTP 429: Provider failure after a final answer");
    expect(useAppStore.getState().draft).toBe("保留的草稿");
  });

  it.each([false, true])("forces cancelled work inline despite a prior collapse, final=%s", (hasFinal) => {
    const { container, rerender } = render(<ChatTurn turn={turn()} conversationId="lifecycle" />);
    if (hasFinal) {
      complete();
      rerender(<ChatTurn turn={turn()} conversationId="lifecycle" />);
      fireEvent.click(screen.getByRole("button", { name: "展开处理步骤" }));
      fireEvent.click(screen.getByRole("button", { name: "收起处理步骤" }));
    }
    markTurnLocallyInterrupted("actual-turn", "assistant", "lifecycle");
    handle({ type: "done", conversation_id: "lifecycle", message_id: "assistant", turn_id: "actual-turn", status: "cancelled",
      reason: "user_interrupted", duration_ms: 196, usage: {} });
    rerender(<ChatTurn turn={turn()} conversationId="lifecycle" />);
    expect(turn().status).toBe("interrupted");
    expect(screen.getByText("我会先查询来源并核对日期。")).toBeTruthy();
    expect(screen.getByLabelText("Agent 处理进度").getAttribute("data-collapsed")).toBe("false");
    expect(container.querySelector("button.agent-loop-process-summary")).toBeNull();
    expect(screen.getByRole("status", { name: "你已停止，已用时 0秒" })).toBeTruthy();
    if (hasFinal) expect(screen.getByText("完成验证。")).toBeTruthy();
    expect(useAppStore.getState().draft).toBe("保留的草稿");
  });

  it("retains explicit activity-view folding for a cancelled turn", () => {
    const view = render(<ChatTurn turn={turn()} conversationId="lifecycle" allowCollapseBeforeFinal />);
    fireEvent.click(screen.getByRole("button", { name: "收起处理步骤" }));
    markTurnLocallyInterrupted("actual-turn", "assistant", "lifecycle");
    handle({ type: "done", conversation_id: "lifecycle", message_id: "assistant", turn_id: "actual-turn", status: "cancelled",
      reason: "user_interrupted", duration_ms: 1000, usage: {} });
    view.rerender(<ChatTurn turn={turn()} conversationId="lifecycle" allowCollapseBeforeFinal />);
    expect(screen.queryByText("我会先查询来源并核对日期。")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "展开处理步骤" }));
    expect(screen.getByText("我会先查询来源并核对日期。")).toBeTruthy();
    expect(screen.getByText("你已停止，已用时 1秒")).toBeTruthy();
  });

  it("renders remote or cold-reloaded user_cancelled turns as interrupted rather than stopped by this client", () => {
    const view = render(<ChatTurn turn={turn()} conversationId="lifecycle" />);
    handle({ type: "done", conversation_id: "lifecycle", message_id: "assistant", turn_id: "actual-turn", status: "cancelled",
      reason: "user_cancelled", duration_ms: 1000, usage: {} });
    view.rerender(<ChatTurn turn={turn()} conversationId="lifecycle" />);
    expect(turn().status).toBe("interrupted");
    expect(turn().interruptedByThisClient).toBe(false);
    expect(screen.queryByText("你已停止，已用时 1秒")).toBeNull();
    expect(screen.getByRole("status", { name: "已中断（用时 1秒）" }).classList.contains("sr-only")).toBe(true);
    expect(view.container.querySelector(".agent-loop-process-summary-wrap")).toBeNull();
    expect(screen.getByText("我会先查询来源并核对日期。")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "收起处理步骤" })).toBeNull();

    view.rerender(<ChatTurn turn={turn()} conversationId="lifecycle" allowCollapseBeforeFinal />);
    fireEvent.click(screen.getByRole("button", { name: "收起处理步骤" }));
    expect(screen.queryByText("我会先查询来源并核对日期。")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "展开处理步骤" }));
    expect(screen.getByText("我会先查询来源并核对日期。")).toBeTruthy();
  });

  it.each(["runtime-first", "done-first"] as const)("keeps failed-final folding and its owned error across %s terminal delivery", (order) => {
    const view = render(<ChatTurn turn={turn()} conversationId="lifecycle" />);
    complete();
    view.rerender(<ChatTurn turn={turn()} conversationId="lifecycle" />);
    const failure = "HTTP 503: Later provider operation failed";
    handle({ type: "error", conversation_id: "lifecycle", message_id: "assistant", turn_id: "actual-turn",
      message: failure, error_type: "api", recoverable: true });
    const runtime = () => handleRuntimeEvent({ type: "agent.run.completed", conversation_id: "lifecycle",
      message_id: "assistant", turn_id: "actual-turn", run_id: "actual-turn", status: "failed",
      terminal_reason: "provider_error", error: failure } as unknown as ServerEvent, "lifecycle");
    const transport = () => handle({ type: "done", conversation_id: "lifecycle", message_id: "assistant", turn_id: "actual-turn",
      status: "failed", reason: "provider_error", duration_ms: 196, usage: {} });
    for (const settle of order === "runtime-first" ? [runtime, transport] : [transport, runtime]) {
      settle();
      view.rerender(<ChatTurn turn={turn()} conversationId="lifecycle" />);
      expect(screen.getByRole("button", { name: "展开处理步骤" })).toBeTruthy();
      expect(screen.queryByText("我会先查询来源并核对日期。")).toBeNull();
      expect(screen.getByText("完成验证。")).toBeTruthy();
      expect(screen.getAllByRole("alert")).toHaveLength(1);
      expect(screen.getByRole("alert").textContent).toContain(failure);
    }
    expect(screen.getByText("用时 0秒")).toBeTruthy();
    expect(useAppStore.getState().messages.find(message => message.id === "assistant")).toMatchObject({
      terminalStatus: "failed", terminationReason: "provider_error", durationMs: 196, failureMessage: failure,
    });
    expect(useAppStore.getState().draft).toBe("保留的草稿");
  });

  it.each(["failed","partial","cancelled"] as const)("preserves an explicit expansion after %s", (status) => {
    const {rerender}=render(<ChatTurn turn={turn()} />);
    complete();rerender(<ChatTurn turn={turn()} />);
    fireEvent.click(screen.getByRole("button",{name:"展开处理步骤"}));
    handle({type:"done",conversation_id:"lifecycle",message_id:"assistant",turn_id:"actual-turn",status,reason:status,usage:{}});
    rerender(<ChatTurn turn={turn()} />);
    expect(screen.getByText("我会先查询来源并核对日期。")).toBeTruthy();
    expect(useAppStore.getState().draft).toBe("保留的草稿");
  });

  it("reopens automatic disclosure when another live model item revokes the completed final qualification", () => {
    const {rerender}=render(<ChatTurn turn={turn()} />);
    complete();rerender(<ChatTurn turn={turn()} />);
    handle({type:"item.started",conversation_id:"lifecycle",message_id:"assistant",turn_id:"actual-turn",item:{id:"continued",type:"agent_message",text:"",status:"in_progress"}});
    useAppStore.getState().appendAgentMessageDelta("continued","继续核对","lifecycle","assistant");
    rerender(<ChatTurn turn={turn()} />);
    expect(screen.getByText("我会先查询来源并核对日期。")).toBeTruthy();
    expect(screen.getByLabelText("Agent 处理进度").getAttribute("data-collapsed")).toBe("false");
  });

  it("keeps pre-final phases inline without premature disclosure and folds as soon as readable model_final starts", () => {
    useAppStore.setState({
      conversationId: "phases",
      isStreaming: true,
      conversationStreaming: { phases: true },
      messages: [
        { id: "u1", role: "user", content: "检查项目文件", timestamp: 1_000 },
        { id: "a1", role: "assistant", content: "", timestamp: 1_100, runStartedAt: 1_000, isStreaming: true, turnId: "t-phases", blocks: [] },
      ],
    });
    const phaseTurn = () => projectMessagesToTurns(useAppStore.getState().messages, useAppStore.getState().isStreaming)[0];
    const emitPhase = (event: Record<string, unknown>) => handleChatStreamEvent(event as ServerEvent, "phases", handlers);

    // main-01: waiting before any block arrives — inline thinking only, no 处理中 / 已处理 toggle
    const { rerender } = render(<ChatTurn turn={phaseTurn()} conversationId="phases" />);
    const waitingStatus = screen.getByRole("status");
    expect(waitingStatus.querySelector(".process-shimmer")?.textContent).toContain("正在思考");
    expect(screen.queryByRole("status", { name: "处理中" })).toBeNull();
    expect(screen.queryByRole("button", { name: "收起处理步骤" })).toBeNull();
    expect(screen.queryByRole("button", { name: "展开处理步骤" })).toBeNull();

    // main-02: reasoning summary delta
    emitPhase({ type: "reasoning_summary.delta", conversation_id: "phases", message_id: "a1", turn_id: "t-phases", delta: "**Checking readme**" });
    rerender(<ChatTurn turn={phaseTurn()} conversationId="phases" />);
    expect(screen.queryByRole("button", { name: "收起处理步骤" })).toBeNull();
    expect(screen.queryByRole("status", { name: "处理中" })).toBeNull();

    // main-03: commentary preamble
    emitPhase({ type: "item.completed", conversation_id: "phases", message_id: "a1", turn_id: "t-phases",
      item: { id: "c1", type: "agent_message", text: "我会先读取目标文件。", source: "commentary", status: "completed" } });
    rerender(<ChatTurn turn={phaseTurn()} conversationId="phases" />);
    expect(screen.getByText("我会先读取目标文件。")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "收起处理步骤" })).toBeNull();

    // main-04 / main-05 / main-06: tool running then settled before final
    emitPhase({ type: "tool_call", conversation_id: "phases", message_id: "a1", turn_id: "t-phases",
      id: "tool-read", name: "read_file", args: { file_path: "README.md" }, status: "running", seq: 1 });
    rerender(<ChatTurn turn={phaseTurn()} conversationId="phases" />);
    expect(screen.queryByRole("button", { name: "收起处理步骤" })).toBeNull();
    emitPhase({ type: "tool_result", conversation_id: "phases", message_id: "a1", turn_id: "t-phases",
      id: "tool-read", name: "read_file", status: "success", success: true, output: "ok", seq: 2 });
    rerender(<ChatTurn turn={phaseTurn()} conversationId="phases" />);
    expect(screen.getByText("我会先读取目标文件。")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "收起处理步骤" })).toBeNull();

    // pending tail must NOT collapse or reveal whole-turn disclosure
    useAppStore.getState().startAgentMessage("pending-1", "phases", "a1", "pending");
    useAppStore.getState().appendAgentMessageDelta("pending-1", "临时探测输出", "phases", "a1", "pending");
    rerender(<ChatTurn turn={phaseTurn()} conversationId="phases" />);
    expect(screen.queryByRole("button", { name: "展开处理步骤" })).toBeNull();
    expect(screen.queryByRole("button", { name: "收起处理步骤" })).toBeNull();
    emitPhase({ type: "item.completed", conversation_id: "phases", message_id: "a1", turn_id: "t-phases",
      item: { id: "pending-1", type: "agent_message", text: "临时探测输出", source: "commentary", status: "completed" } });

    // main-07: model_final starts streaming readable text (not yet completed) -> disclosure appears & folds immediately
    emitPhase({ type: "item.started", conversation_id: "phases", message_id: "a1", turn_id: "t-phases",
      item: { id: "final-1", type: "agent_message", text: "", source: "model_final", status: "in_progress" } });
    useAppStore.getState().appendAgentMessageDelta("final-1", "首段最终结论已经可读。", "phases", "a1", "model_final");
    rerender(<ChatTurn turn={phaseTurn()} conversationId="phases" />);
    const liveFolded = screen.getByRole("button", { name: "展开处理步骤" });
    expect(liveFolded.getAttribute("aria-expanded")).toBe("false");
    expect(liveFolded.textContent).toMatch(/^处理中，已用时 /);
    expect(screen.getByText("首段最终结论已经可读。")).toBeTruthy();
    expect(screen.queryByText("我会先读取目标文件。")).toBeNull();

    // Post-final tool activity reopens process inline without whole-turn toggle
    emitPhase({ type: "item.completed", conversation_id: "phases", message_id: "a1", turn_id: "t-phases",
      item: { id: "final-1", type: "agent_message", text: "首段最终结论已经可读。", source: "model_final", status: "completed" } });
    emitPhase({ type: "tool_call", conversation_id: "phases", message_id: "a1", turn_id: "t-phases",
      id: "tool-post", name: "run_command", args: { command: "pwd" }, status: "running", seq: 3 });
    rerender(<ChatTurn turn={phaseTurn()} conversationId="phases" />);
    expect(screen.getByText("我会先读取目标文件。")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "展开处理步骤" })).toBeNull();
    expect(screen.queryByRole("button", { name: "收起处理步骤" })).toBeNull();

    // main-08 / main-09: post-final finishes, second model_final commits, then done completes turn
    emitPhase({ type: "tool_result", conversation_id: "phases", message_id: "a1", turn_id: "t-phases",
      id: "tool-post", name: "run_command", status: "success", success: true, output: "/work", exit_code: 0, seq: 4 });
    emitPhase({ type: "item.completed", conversation_id: "phases", message_id: "a1", turn_id: "t-phases",
      item: { id: "final-2", type: "agent_message", text: "补充验证已完成。", source: "model_final", status: "completed" }, finish_reason: "stop" });
    rerender(<ChatTurn turn={phaseTurn()} conversationId="phases" />);
    expect(screen.getByRole("button", { name: "展开处理步骤" }).textContent).toMatch(/^处理中，已用时 /);
    emitPhase({ type: "done", conversation_id: "phases", message_id: "a1", turn_id: "t-phases", status: "completed", duration_ms: 4_000, usage: {} });
    rerender(<ChatTurn turn={phaseTurn()} conversationId="phases" />);
    expect(screen.getByRole("button", { name: "展开处理步骤" }).textContent).toMatch(/^用时 /);
    expect(screen.getByText(/补充验证已完成。/)).toBeTruthy();
  });
});
