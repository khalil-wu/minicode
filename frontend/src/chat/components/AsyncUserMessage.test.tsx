/* @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useAppStore } from "../../stores";
import { loadPromptDrafts, promptDraftKey } from "../../stores/prompt-drafts";
import type { TextContentBlock } from "../../stores/types";
import { AsyncUserMessage, formatAsyncQuestionReply } from "./AsyncUserMessage";
import { parseAsyncQuestionReplyFrames } from "../async-question-replies";
import { sendChatMessage } from "../send-chat-message";

vi.mock("../send-chat-message", () => ({ sendChatMessage: vi.fn(async () => false) }));

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.removeItem("minicode.agentPromptDrafts");
  useAppStore.setState({
    promptDrafts: {},
    draft: "",
    conversationId: "question-owner",
    messages: [
      { id: "owner-streaming", turnId: "question-original-turn", role: "assistant", content: "working", artifacts: [], timestamp: 1, isStreaming: true },
      { id: "new-answer", turnId: "new-unrelated-turn", role: "assistant", content: "new work", artifacts: [], timestamp: 2, isStreaming: true },
    ],
    conversationMessages: {},
    sideChats: {},
  });
});

afterEach(() => {
  vi.useRealTimers();
  cleanup();
  localStorage.removeItem("minicode.agentPromptDrafts");
});

const questionMessage: TextContentBlock = {
  type: "text",
  itemId: "draft-question",
  content: "Select a choice",
  delivery: "async",
  questions: [{ title: "Choice", options: ["Keep original", "Change scope"] }],
};

it("keeps historical questions off the draft and assistant delta paths", () => {
  let historyReads = 0;
  const first = {
    get role() { historyReads += 1; return "user" as const; },
    id: "earlier-prompt", content: "Earlier prompt", artifacts: [], timestamp: 1,
  };
  const [owner] = useAppStore.getState().messages;
  useAppStore.setState({
    messages: [first, {
      ...owner,
      blocks: [{ type: "text", itemId: "answer-text", content: "Working", isStreaming: true }],
    }],
  });
  render(<>
    <AsyncUserMessage conversationId="question-owner" turnId="earlier-turn" readOnly={false}
      turnActive={false} message={{ ...questionMessage, itemId: "earlier-form" }} />
    <AsyncUserMessage conversationId="question-owner" turnId={owner.turnId} readOnly={false} message={questionMessage} />
  </>);

  historyReads = 0;
  act(() => useAppStore.getState().setDraft("new main draft"));
  expect(historyReads).toBe(0);
  act(() => useAppStore.getState().appendAgentMessageDelta("answer-text", " now", "question-owner", owner.id));
  expect(useAppStore.getState().messages.at(-1)?.blocks?.[0]).toMatchObject({ content: "Working now" });
  expect(historyReads).toBe(0);
  expect(screen.getAllByRole("radio", { name: "Keep original" }).map(button => (button as HTMLButtonElement).disabled))
    .toEqual([true, false]);
});

it("refreshes answers and streaming ownership on reply changes, replacement and conversation switches", () => {
  const [owner] = useAppStore.getState().messages;
  const finished = { ...owner, id: "later-message", isStreaming: false };
  const reply = {
    id: "persisted-answer", role: "user" as const, artifacts: [], timestamp: 3,
    asyncRequestId: questionMessage.itemId, content: "Choice\nKeep original", deliveryStatus: "sent" as const,
  };
  useAppStore.setState({ messages: [owner, finished, reply] });
  render(<AsyncUserMessage conversationId="question-owner" turnId={owner.turnId} readOnly={false} message={questionMessage} />);
  const checked = (name: string) => screen.getByRole("radio", { name }).getAttribute("aria-checked");
  const fieldset = () => screen.getByRole("group") as HTMLFieldSetElement;
  expect(checked("Keep original")).toBe("true");
  expect(fieldset().disabled).toBe(false);

  act(() => useAppStore.setState({ messages: [owner, finished, { ...reply, deliveryStatus: "failed" }] }));
  expect(checked("Keep original")).toBe("false");
  act(() => useAppStore.setState({
    conversationId: "another-thread",
    messages: [owner, reply],
    conversationMessages: { "question-owner": [finished, { ...reply, content: "Choice\nChange scope" }] },
  }));
  expect(checked("Change scope")).toBe("true");
  expect(fieldset().disabled).toBe(true);
  act(() => useAppStore.setState({ conversationId: "question-owner", messages: [owner, reply] }));
  expect(checked("Keep original")).toBe("true");
  expect(fieldset().disabled).toBe(false);
  expect(sendChatMessage).not.toHaveBeenCalled();
});

it("confirms a single-question option after 180ms and steers only its original owning turn", async () => {
  vi.useFakeTimers();
  render(
    <AsyncUserMessage
      conversationId="question-owner"
      turnId="question-original-turn"
      readOnly={false}
      message={{
        type: "text",
        itemId: "original-question",
        content: "Select a choice",
        delivery: "async",
        questions: [{ title: "Choice", options: ["Keep original"] }],
      }}
    />,
  );

  const option = screen.getByRole("radio", { name: "Keep original" });
  expect(option.getAttribute("aria-checked")).toBe("false");

  fireEvent.click(option);
  expect(option.getAttribute("aria-checked")).toBe("true");
  expect(option.getAttribute("data-advancing")).toBe("true");

  await act(async () => {
    vi.advanceTimersByTime(179);
  });
  expect(sendChatMessage).not.toHaveBeenCalled();

  await act(async () => {
    vi.advanceTimersByTime(1);
    await Promise.resolve();
  });

  expect(sendChatMessage).toHaveBeenCalledTimes(1);
  const callArg = vi.mocked(sendChatMessage).mock.calls[0][0];
  expect(callArg).toMatchObject({
    asyncRequestId: "original-question",
    allowWhileStreaming: true,
    busyBehavior: "steer",
    expectedTurnId: "question-original-turn",
    awaitAdmission: true,
    displayContent: "Choice\nKeep original",
    backendContent: formatAsyncQuestionReply([{
      questionItemId: JSON.stringify(["request_user_input_async", "original-question", 0]),
      question: "Choice",
      answer: "Keep original",
    }]),
  });
  expect(callArg.active?.()).toBe(true);
});

it("advances step-by-step after 180ms on multi-question forms and submits once on the final question", async () => {
  vi.useFakeTimers();
  const threeQuestions: TextContentBlock = {
    type: "text",
    itemId: "multi-step-question",
    content: "Answer three questions",
    delivery: "async",
    questions: [
      { title: "Step one", options: ["Alpha", "Beta"] },
      { title: "Step two", options: ["Gamma", "Delta"] },
      { title: "Step three", options: ["Epsilon", "Zeta"] },
    ],
  };

  render(<AsyncUserMessage conversationId="question-owner" turnId="question-original-turn" readOnly={false} message={threeQuestions} />);

  expect(screen.getByText("Step one")).toBeTruthy();
  expect(screen.getByText("第 1 题，共 3 题")).toBeTruthy();
  expect(screen.queryByText("Step two")).toBeNull();
  expect(screen.getByRole("button", { name: "下一步" })).toBeTruthy();

  fireEvent.click(screen.getByRole("radio", { name: "Alpha" }));
  await act(async () => {
    vi.advanceTimersByTime(179);
  });
  expect(screen.getByText("Step one")).toBeTruthy();
  expect(sendChatMessage).not.toHaveBeenCalled();

  await act(async () => {
    vi.advanceTimersByTime(1);
  });
  expect(screen.getByText("Step two")).toBeTruthy();
  expect(screen.getByText("第 2 题，共 3 题")).toBeTruthy();
  expect(sendChatMessage).not.toHaveBeenCalled();

  fireEvent.click(screen.getByRole("radio", { name: "Delta" }));
  await act(async () => {
    vi.advanceTimersByTime(180);
  });
  expect(screen.getByText("Step three")).toBeTruthy();
  expect(screen.getByText("第 3 题，共 3 题")).toBeTruthy();
  expect(screen.getByRole("button", { name: "发送回答" })).toBeTruthy();
  expect(sendChatMessage).not.toHaveBeenCalled();

  fireEvent.click(screen.getByRole("radio", { name: "Epsilon" }));
  await act(async () => {
    vi.advanceTimersByTime(179);
  });
  expect(sendChatMessage).not.toHaveBeenCalled();

  await act(async () => {
    vi.advanceTimersByTime(1);
    await Promise.resolve();
  });
  expect(sendChatMessage).toHaveBeenCalledTimes(1);
  expect(sendChatMessage).toHaveBeenCalledWith(expect.objectContaining({
    asyncRequestId: "multi-step-question",
    expectedTurnId: "question-original-turn",
    displayContent: "Step one\nAlpha\n\nStep two\nDelta\n\nStep three\nEpsilon",
    backendContent: formatAsyncQuestionReply([
      { questionItemId: JSON.stringify(["request_user_input_async", "multi-step-question", 0]), question: "Step one", answer: "Alpha" },
      { questionItemId: JSON.stringify(["request_user_input_async", "multi-step-question", 1]), question: "Step two", answer: "Delta" },
      { questionItemId: JSON.stringify(["request_user_input_async", "multi-step-question", 2]), question: "Step three", answer: "Epsilon" },
    ]),
  }));
});

it("restores each question's saved draft after the message remounts", () => {
  const message: TextContentBlock = { ...questionMessage, questions: [...questionMessage.questions!, { title: "Timing" }] };
  const props = { conversationId: "question-owner", turnId: "question-original-turn", readOnly: false, message };
  const first = render(<AsyncUserMessage {...props} />);
  fireEvent.click(screen.getByRole("radio", { name: "其他" }));
  fireEvent.change(screen.getByRole("textbox", { name: "Choice" }), { target: { value: "Keep the draft scope" } });
  fireEvent.click(screen.getByRole("button", { name: "下一题" }));
  fireEvent.change(screen.getByRole("textbox", { name: "Timing" }), { target: { value: "Next week" } });
  first.unmount();

  useAppStore.setState({ promptDrafts: loadPromptDrafts() });
  render(<AsyncUserMessage {...props} />);

  expect((screen.getByRole("textbox", { name: "Timing" }) as HTMLTextAreaElement).value).toBe("Next week");
  fireEvent.click(screen.getByRole("button", { name: "上一题" }));
  expect(screen.getByRole("radio", { name: "其他" }).getAttribute("aria-checked")).toBe("true");
  expect((screen.getByRole("textbox", { name: "Choice" }) as HTMLTextAreaElement).value).toBe("Keep the draft scope");
});

it("does not auto-send on Other freeform input and preserves freeform text when switching options", async () => {
  vi.useFakeTimers();
  const props = { conversationId: "question-owner", turnId: "question-original-turn", readOnly: false, message: questionMessage };
  const first = render(<AsyncUserMessage {...props} />);
  fireEvent.click(screen.getByRole("radio", { name: "其他" }));
  fireEvent.change(screen.getByRole("textbox", { name: "Choice" }), { target: { value: "A retained custom answer" } });
  await act(async () => {
    vi.advanceTimersByTime(500);
  });
  expect(sendChatMessage).not.toHaveBeenCalled();

  fireEvent.click(screen.getByRole("radio", { name: "Change scope" }));
  expect(screen.queryByRole("textbox", { name: "Choice" })).toBeNull();
  // Unmounting before 180ms cancels the pending choice confirm while keeping draft state.
  first.unmount();
  await act(async () => {
    vi.advanceTimersByTime(300);
  });
  expect(sendChatMessage).not.toHaveBeenCalled();

  render(<AsyncUserMessage {...props} />);
  expect(screen.getByRole("radio", { name: "Change scope" }).getAttribute("aria-checked")).toBe("true");
  fireEvent.click(screen.getByRole("radio", { name: "其他" }));
  expect((screen.getByRole("textbox", { name: "Choice" }) as HTMLTextAreaElement).value).toBe("A retained custom answer");

  fireEvent.click(screen.getByRole("button", { name: "发送回答" }));
  await act(async () => {
    await Promise.resolve();
  });
  expect(sendChatMessage).toHaveBeenCalledTimes(1);
  expect(sendChatMessage).toHaveBeenCalledWith(expect.objectContaining({
    displayContent: "Choice\nA retained custom answer",
    backendContent: formatAsyncQuestionReply([{
      questionItemId: JSON.stringify(["request_user_input_async", "draft-question", 0]),
      question: "Choice",
      answer: "A retained custom answer",
    }]),
    expectedTurnId: "question-original-turn",
  }));
});

it("cancels pending 180ms confirm when rapid-clicked or when the owning turn ends mid-window", async () => {
  vi.useFakeTimers();
  useAppStore.setState({
    messages: [
      { id: "owner-assistant", turnId: "question-original-turn", role: "assistant", content: "working", artifacts: [], timestamp: 1, isStreaming: true },
    ],
  });
  const view = render(<AsyncUserMessage conversationId="question-owner" turnId="question-original-turn" readOnly={false} message={questionMessage} />);

  // Rapid clicks inside 180ms do not trigger duplicate sends once the first completes.
  fireEvent.click(screen.getByRole("radio", { name: "Keep original" }));
  fireEvent.click(screen.getByRole("radio", { name: "Change scope" }));
  expect(screen.getByRole("radio", { name: "Keep original" }).getAttribute("data-advancing")).toBe("true");

  // If the owning turn stops streaming before 180ms elapses, the confirm timer is cancelled and form withdraws.
  act(() => {
    useAppStore.setState({
      messages: [
        { id: "owner-assistant", turnId: "question-original-turn", role: "assistant", content: "done", artifacts: [], timestamp: 1, isStreaming: false },
      ],
    });
  });

  await act(async () => {
    vi.advanceTimersByTime(300);
  });
  expect(sendChatMessage).not.toHaveBeenCalled();
  // W4FE2-13: Unanswered question stays visible in read-only history with disabled controls after turn ends.
  expect(view.container.textContent).toContain("Choice");
  expect(screen.getByText("未回答")).toBeTruthy();
  expect((screen.getByRole("radio", { name: "Keep original" }) as HTMLButtonElement).disabled).toBe(true);
  expect(screen.queryByRole("button", { name: "发送回答" })).toBeNull();
});

it("keeps unanswered questions visible in read-only state when turnActive becomes false or turnId is missing without losing drafts", () => {
  useAppStore.setState({ draft: "MAIN_COMPOSER_DRAFT" });
  const props = { conversationId: "question-owner", turnId: "question-original-turn", readOnly: false, message: questionMessage };
  const ownerKey = promptDraftKey({ requestId: questionMessage.itemId!, conversationId: "question-owner", inputOwner: { turnId: "question-original-turn", messageId: questionMessage.itemId } });

  const view = render(<AsyncUserMessage {...props} turnActive />);
  fireEvent.click(screen.getByRole("radio", { name: "其他" }));
  fireEvent.change(screen.getByRole("textbox", { name: "Choice" }), { target: { value: "Saved async draft" } });

  view.rerender(<AsyncUserMessage {...props} turnActive={false} />);
  expect(screen.queryByRole("button", { name: "发送回答" })).toBeNull();
  expect((screen.getByRole("textbox", { name: "Choice" }) as HTMLTextAreaElement).disabled).toBe(true);
  expect(screen.getByText("未回答")).toBeTruthy();
  expect(useAppStore.getState().promptDrafts[ownerKey]?.userInputDraft?.answers[JSON.stringify(["request_user_input_async", "draft-question", 0])]).toEqual({
    selectedOptionId: null,
    freeformText: "Saved async draft",
  });
  expect(useAppStore.getState().draft).toBe("MAIN_COMPOSER_DRAFT");

  // Missing turnId cannot answer, and stays visible in read-only history.
  view.rerender(<AsyncUserMessage {...props} turnId={undefined} turnActive />);
  expect(screen.queryByRole("button", { name: "发送回答" })).toBeNull();
  expect((screen.getByRole("radio", { name: "Keep original" }) as HTMLButtonElement).disabled).toBe(true);

  // W4FE2-13: Unknown / missing owning turn in store messages is NOT treated as streaming.
  view.rerender(<AsyncUserMessage {...props} turnId="missing-stale-turn" turnActive />);
  expect(screen.queryByRole("button", { name: "发送回答" })).toBeNull();
  expect((screen.getByRole("radio", { name: "Keep original" }) as HTMLButtonElement).disabled).toBe(true);

  // Answered form remains visible in read-only state after turn completion.
  act(() => {
    useAppStore.setState(state => ({
      messages: [
        ...state.messages,
        { id: "admitted-answer", role: "user", asyncRequestId: questionMessage.itemId, content: "Choice\nKeep original", artifacts: [], timestamp: 3, deliveryStatus: "sent" },
      ],
    }));
  });
  view.rerender(<AsyncUserMessage {...props} turnActive={false} />);
  expect((screen.getByRole("button", { name: "已回答" }) as HTMLButtonElement).disabled).toBe(true);
});

it("keeps drafts isolated by their actual conversation and turn owners", () => {
  useAppStore.setState({
    messages: [
      { id: "owner-streaming", turnId: "question-original-turn", role: "assistant", content: "working", artifacts: [], timestamp: 1, isStreaming: true },
      { id: "another-turn-streaming", turnId: "another-turn", role: "assistant", content: "working", artifacts: [], timestamp: 2, isStreaming: true },
    ],
    conversationMessages: {
      "another-conversation": [
        { id: "other-conv-streaming", turnId: "question-original-turn", role: "assistant", content: "working", artifacts: [], timestamp: 1, isStreaming: true },
      ],
    },
  });
  const props = { conversationId: "question-owner", turnId: "question-original-turn", readOnly: false, message: questionMessage };
  const view = render(<AsyncUserMessage {...props} />);
  fireEvent.click(screen.getByRole("radio", { name: "其他" }));
  fireEvent.change(screen.getByRole("textbox", { name: "Choice" }), { target: { value: "Original owner draft" } });

  view.rerender(<AsyncUserMessage {...props} conversationId="another-conversation" />);
  expect(screen.getByRole("radio", { name: "Keep original" }).getAttribute("aria-checked")).toBe("false");
  expect(screen.getByRole("radio", { name: "其他" }).getAttribute("aria-checked")).toBe("false");
  fireEvent.click(screen.getByRole("radio", { name: "其他" }));
  expect((screen.getByRole("textbox", { name: "Choice" }) as HTMLTextAreaElement).value).toBe("");
  fireEvent.change(screen.getByRole("textbox", { name: "Choice" }), { target: { value: "Other conversation draft" } });

  view.rerender(<AsyncUserMessage {...props} turnId="another-turn" />);
  expect(screen.getByRole("radio", { name: "Keep original" }).getAttribute("aria-checked")).toBe("false");
  expect(screen.getByRole("radio", { name: "其他" }).getAttribute("aria-checked")).toBe("false");
  fireEvent.click(screen.getByRole("radio", { name: "其他" }));
  expect((screen.getByRole("textbox", { name: "Choice" }) as HTMLTextAreaElement).value).toBe("");
  fireEvent.change(screen.getByRole("textbox", { name: "Choice" }), { target: { value: "Other turn draft" } });

  view.rerender(<AsyncUserMessage {...props} />);
  expect((screen.getByRole("textbox", { name: "Choice" }) as HTMLTextAreaElement).value).toBe("Original owner draft");
  view.rerender(<AsyncUserMessage {...props} conversationId="another-conversation" />);
  expect((screen.getByRole("textbox", { name: "Choice" }) as HTMLTextAreaElement).value).toBe("Other conversation draft");
  view.rerender(<AsyncUserMessage {...props} turnId="another-turn" />);
  expect((screen.getByRole("textbox", { name: "Choice" }) as HTMLTextAreaElement).value).toBe("Other turn draft");
});

it("keeps an unadmitted answer pending and restores the draft after rejection", async () => {
  const props = { conversationId: "question-owner", turnId: "question-original-turn", readOnly: false, message: questionMessage };
  const view = render(<AsyncUserMessage {...props} />);
  fireEvent.click(screen.getByRole("radio", { name: "其他" }));
  fireEvent.change(screen.getByRole("textbox", { name: "Choice" }), { target: { value: "Keep my rejected answer" } });
  act(() => useAppStore.setState(state => ({
    messages: [
      ...state.messages,
      {
        id: "pending-answer",
        role: "user",
        asyncRequestId: questionMessage.itemId,
        content: "Keep my rejected answer",
        artifacts: [],
        timestamp: 3,
        deliveryStatus: "sending",
      },
    ],
  })));
  expect((screen.getByRole("button", { name: "发送中…" }) as HTMLButtonElement).disabled).toBe(true);
  view.unmount();
  render(<AsyncUserMessage {...props} />);
  expect(screen.queryByRole("button", { name: "已回答" })).toBeNull();
  act(() => useAppStore.setState(state => ({
    messages: state.messages.map(item => item.id === "pending-answer"
      ? { ...item, deliveryStatus: "failed" as const }
      : item),
  })));
  expect((screen.getByRole("button", { name: "发送回答" }) as HTMLButtonElement).disabled).toBe(false);
  expect((screen.getByRole("textbox", { name: "Choice" }) as HTMLTextAreaElement).value).toBe("Keep my rejected answer");
  act(() => useAppStore.setState(state => ({
    messages: state.messages.map(item => item.id === "pending-answer"
      ? { ...item, deliveryStatus: "sent" as const }
      : item),
  })));
  await waitFor(() => expect((screen.getByRole("button", { name: "已回答" }) as HTMLButtonElement).disabled).toBe(true));
});

it("BE-ASYNC-ANSWER-QUESTION-IDENTITY-LOST: preserves per-question identity in backendContent for identical-title async forms and keeps sibling draft isolation", async () => {
  vi.useFakeTimers();
  vi.mocked(sendChatMessage).mockImplementation(async () => true);
  useAppStore.setState({
    conversationId: "dual-conv",
    messages: [
      { id: "turn-streaming", turnId: "dual-turn", role: "assistant", content: "working", artifacts: [], timestamp: 1, isStreaming: true },
    ],
  });
  const formA: TextContentBlock = {
    type: "text",
    itemId: "async:call_A",
    content: "是否今天发布？",
    delivery: "async",
    questions: [{ title: "是否今天发布？", options: ["是", "否"] }],
  };
  const formB: TextContentBlock = {
    type: "text",
    itemId: "async:call_B",
    content: "是否今天发布？",
    delivery: "async",
    questions: [{ title: "是否今天发布？", options: ["是", "否"] }],
  };

  render(
    <>
      <div data-testid="form-a">
        <AsyncUserMessage conversationId="dual-conv" turnId="dual-turn" readOnly={false} message={formA} />
      </div>
      <div data-testid="form-b">
        <AsyncUserMessage conversationId="dual-conv" turnId="dual-turn" readOnly={false} message={formB} />
      </div>
    </>,
  );

  // Put an uncommitted freeform draft in form A before answering form B
  const containerA = screen.getByTestId("form-a");
  const containerB = screen.getByTestId("form-b");
  fireEvent.click(within(containerA).getByRole("radio", { name: "其他" }));
  fireEvent.change(within(containerA).getByRole("textbox", { name: "是否今天发布？" }), { target: { value: "暂缓到明晚" } });

  // Answer only form B by selecting "是" (auto-submits after 180ms confirm window)
  fireEvent.click(within(containerB).getByRole("radio", { name: "是" }));
  await act(async () => {
    vi.advanceTimersByTime(180);
    await Promise.resolve();
  });

  expect(sendChatMessage).toHaveBeenCalledTimes(1);
  const bCall = vi.mocked(sendChatMessage).mock.calls[0][0];
  expect(bCall.asyncRequestId).toBe("async:call_B");
  expect(bCall.displayContent).toBe("是否今天发布？\n是");
  expect(bCall.backendContent).toBe(
    '<send_user_message_question_reply>\n[{"answer":"是","question":"是否今天发布？","questionItemId":"[\\"request_user_input_async\\",\\"async:call_B\\",0]"}]\n</send_user_message_question_reply>',
  );
  expect(bCall.backendContent).not.toContain("async:call_A");

  // Form A keeps its draft and stays interactive after form B is admitted
  const ownerKeyA = promptDraftKey({
    requestId: "async:call_A",
    conversationId: "dual-conv",
    inputOwner: { turnId: "dual-turn", messageId: "async:call_A" },
  });
  expect(useAppStore.getState().promptDrafts[ownerKeyA]?.userInputDraft?.answers[
    JSON.stringify(["request_user_input_async", "async:call_A", 0])
  ]?.freeformText).toBe("暂缓到明晚");

  act(() => {
    useAppStore.setState(state => ({
      messages: [
        ...state.messages,
        { id: "msg-b", role: "user", asyncRequestId: "async:call_B", content: "是否今天发布？\n是", artifacts: [], timestamp: 2, deliveryStatus: "sent" },
      ],
    }));
  });
  expect((within(containerB).getByRole("button", { name: "已回答" }) as HTMLButtonElement).disabled).toBe(true);
  expect((within(containerA).getByRole("button", { name: "发送回答" }) as HTMLButtonElement).disabled).toBe(false);

  // Submit form A separately -> carries call_A identity distinct from call_B
  fireEvent.click(within(containerA).getByRole("button", { name: "发送回答" }));
  await act(async () => {
    await Promise.resolve();
  });
  expect(sendChatMessage).toHaveBeenCalledTimes(2);
  const aCall = vi.mocked(sendChatMessage).mock.calls[1][0];
  expect(aCall.asyncRequestId).toBe("async:call_A");
  expect(aCall.displayContent).toBe("是否今天发布？\n暂缓到明晚");
  expect(aCall.backendContent).toContain('\\"async:call_A\\"');
  expect(aCall.backendContent).not.toContain("async:call_B");

  // Codex Rust boundary checks: newline sanitization, 512-byte multi-byte truncation, and oversized ID fallback
  const longUnicode = "测".repeat(200);
  const truncated = formatAsyncQuestionReply([{
    questionItemId: JSON.stringify(["request_user_input_async", "async:short", 0]),
    question: `${longUnicode}\r\n第二行`,
    answer: "确认",
  }]);
  expect(truncated).toContain('"question":"' + "测".repeat(170) + '"');
  expect(truncated).not.toContain("\r");

  const fallback = formatAsyncQuestionReply([{
    questionItemId: "x".repeat(513),
    question: "Line1\nLine2",
    answer: "Fallback answer",
  }]);
  expect(fallback).toBe("> Line1 Line2\n\nFallback answer");
});

it("parses Codex single-object and array reply frames strictly without hijacking ordinary prose mentioning the tag", () => {
  const singleObjFrame = `<send_user_message_question_reply>${JSON.stringify({
    questionItemId: JSON.stringify(["request_user_input_async", "async:single", 0]),
    question: "Deploy today?",
    answer: "Yes",
  })}</send_user_message_question_reply>`;
  expect(parseAsyncQuestionReplyFrames(singleObjFrame)).toEqual([{
    questionItemId: JSON.stringify(["request_user_input_async", "async:single", 0]),
    question: "Deploy today?",
    answer: "Yes",
  }]);

  const arrayFrame = `<send_user_message_question_reply>${JSON.stringify([{
    questionItemId: JSON.stringify(["request_user_input_async", "async:arr", 0]),
    question: "Q1",
    answer: "A1",
  }])}</send_user_message_question_reply>`;
  expect(parseAsyncQuestionReplyFrames(arrayFrame)).toHaveLength(1);

  const proseMention = `Please explain how ${singleObjFrame} works in the parser.`;
  expect(parseAsyncQuestionReplyFrames(proseMention)).toEqual([]);
});

it("shows submit when revisiting an earlier question after later questions are already resolved and disables skip on skipped questions", async () => {
  vi.useFakeTimers();
  vi.mocked(sendChatMessage).mockResolvedValue(true);
  const twoQuestionBlock: TextContentBlock = {
    type: "text",
    itemId: "async:two-step",
    content: "Please answer both",
    delivery: "async",
    questions: [
      { title: "First question", options: ["Alpha", "Beta"] },
      { title: "Second question", options: ["One", "Two"] },
    ],
  };

  useAppStore.setState({
    conversationId: "question-owner",
    messages: [
      { id: "streaming-async", turnId: "async-turn", role: "assistant", content: "", artifacts: [], timestamp: 1, isStreaming: true },
      {
        id: "reply-q2",
        role: "user",
        asyncRequestId: "async:two-step",
        content: "Second question\nOne",
        backendContent: formatAsyncQuestionReply([{
          questionItemId: JSON.stringify(["request_user_input_async", "async:two-step", 1]),
          question: "Second question",
          answer: "One",
        }]),
        artifacts: [],
        timestamp: 2,
        deliveryStatus: "sent",
      },
    ],
  });

  render(<AsyncUserMessage message={twoQuestionBlock} conversationId="question-owner" turnId="async-turn" turnActive readOnly={false} />);

  // Q2 is already resolved, so Q1 (index 0) has no later unresolved question -> button must read "发送回答" (not "下一步").
  expect(screen.getByRole("button", { name: "发送回答" })).toBeTruthy();
  expect(screen.queryByRole("button", { name: "下一步" })).toBeNull();

  // Skipping Q1 when Q2 is already resolved disables the Skip button on that skipped question.
  fireEvent.click(screen.getByRole("button", { name: "跳过" }));
  const skipButton = screen.getByRole("button", { name: "跳过" }) as HTMLButtonElement;
  expect(skipButton.disabled).toBe(true);

  // Selecting an option on Q1 submits immediately (instead of trying to advance to Q2).
  fireEvent.click(screen.getByRole("radio", { name: "Alpha" }));
  await act(async () => {
    await vi.advanceTimersByTimeAsync(250);
  });
  expect(sendChatMessage).toHaveBeenCalledTimes(1);
});

it("W10UX-12: unlocks answered question for Send update, supports @ file mention picker and dictation in freeform input", async () => {
  vi.mocked(sendChatMessage).mockResolvedValue(true);
  const workspaceProto = await import("../../protocol/workspace");
  const { dictationController } = await import("../../composer/dictation-controller");
  const searchSpy = vi.spyOn(workspaceProto, "searchWorkspaceFiles").mockResolvedValue([
    { path: "/repo/src/app.ts", rel_path: "src/app.ts", name: "app.ts", is_dir: false },
  ] as never);
  let capturedInsert: ((text: string) => Promise<boolean>) | undefined;
  const dictationSpy = vi.spyOn(dictationController, "start").mockImplementation(async (target) => {
    if (target?.kind === "external") capturedInsert = target.insert;
  });

  try {
    useAppStore.setState({
      conversationId: "question-owner",
      workingDirectory: "/repo",
      messages: [
        { id: "streaming-async", turnId: "async-turn", role: "assistant", content: "", artifacts: [], timestamp: 1, isStreaming: true },
        {
          id: "reply-initial",
          role: "user",
          asyncRequestId: "draft-question",
          content: "Choice\nKeep original",
          backendContent: formatAsyncQuestionReply([{
            questionItemId: JSON.stringify(["request_user_input_async", "draft-question", 0]),
            question: "Choice",
            answer: "Keep original",
          }]),
          artifacts: [],
          timestamp: 2,
          deliveryStatus: "sent",
        },
      ],
    });

    render(
      <AsyncUserMessage
        message={questionMessage}
        conversationId="question-owner"
        turnId="async-turn"
        turnActive
        readOnly={false}
      />,
    );

    // Initially unmodified answered question shows disabled "已回答", while options are unlocked
    expect((screen.getByRole("button", { name: "已回答" }) as HTMLButtonElement).disabled).toBe(true);
    const changeScope = screen.getByRole("radio", { name: "Change scope" }) as HTMLButtonElement;
    expect(changeScope.disabled).toBe(false);

    // Selecting a different option unlocks "发送更新" and resends the updated answer explicitly
    fireEvent.click(changeScope);
    const updateBtn = screen.getByRole("button", { name: "发送更新" }) as HTMLButtonElement;
    expect(updateBtn.disabled).toBe(false);
    fireEvent.click(updateBtn);
    await waitFor(() => expect(sendChatMessage).toHaveBeenCalledTimes(1));
    expect(vi.mocked(sendChatMessage).mock.calls[0][0].displayContent).toBe("Choice\nChange scope");

    // Switching to Other freeform supports @ mention insertion and voice dictation
    fireEvent.click(screen.getByRole("radio", { name: "其他" }));
    const textarea = screen.getByRole("textbox", { name: "Choice" }) as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: "Check @app", selectionStart: 10 } });
    const mentionMenu = await screen.findByTestId("async-user-mention-menu");
    fireEvent.click(within(mentionMenu).getByRole("option", { name: "src/app.ts" }));
    expect(textarea.value).toContain("@src/app.ts ");

    fireEvent.click(screen.getByTestId("async-user-dictation-btn"));
    expect(dictationSpy).toHaveBeenCalledTimes(1);
    expect(capturedInsert).toBeTypeOf("function");
    await act(async () => {
      await capturedInsert!("please verify");
    });
    expect((screen.getByRole("textbox", { name: "Choice" }) as HTMLTextAreaElement).value).toContain("please verify");
  } finally {
    searchSpy.mockRestore();
    dictationSpy.mockRestore();
  }
});
