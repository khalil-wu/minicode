/* @vitest-environment jsdom */
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { LanguageProvider } from "../../i18n";
import type { AssistantMarkdownCellState } from "../../chat/cells/cell-types";
import { AssistantResponseAnnouncement, resetAssistantResponseAnnouncementsForTests } from "./AssistantResponseAnnouncement";
import { FinalAnswer } from "./FinalAnswer";

const answerCell = (markdownSource: string, isStreaming: boolean): AssistantMarkdownCellState => ({
  kind: "assistant_markdown",
  id: "turn-1-final",
  messageId: "turn-1-final",
  markdownSource,
  phase: "final",
  copyable: true,
  createdAt: 1,
  isStreaming,
  source: "stream",
});

beforeEach(() => {
  resetAssistantResponseAnnouncementsForTests();
  vi.useFakeTimers();
});

afterEach(() => {
  cleanup();
  resetAssistantResponseAnnouncementsForTests();
  vi.useRealTimers();
});

it("announces start, incremental progress every 5s, completion with new content, and clears after 5s", () => {
  const view = render(
    <LanguageProvider locale="en-US">
      <AssistantResponseAnnouncement itemId="item-1" conversationId="conv-1" content="Hello" completed={false} />
    </LanguageProvider>,
  );
  const node = screen.getByRole("status");
  expect(node.className).toBe("sr-only");
  expect(node.getAttribute("aria-live")).toBe("polite");
  expect(node.getAttribute("aria-atomic")).toBe("true");
  expect(node.hasAttribute("data-thread-find-skip")).toBe(true);
  expect(node.textContent).toBe("Response started");

  act(() => { vi.advanceTimersByTime(5000); });
  expect(node.textContent).toBe("Response: Hello");

  view.rerender(
    <LanguageProvider locale="en-US">
      <AssistantResponseAnnouncement itemId="item-1" conversationId="conv-1" content="Hello world" completed={false} />
    </LanguageProvider>,
  );
  act(() => { vi.advanceTimersByTime(5000); });
  expect(node.textContent).toBe("Response: world");

  view.rerender(
    <LanguageProvider locale="en-US">
      <AssistantResponseAnnouncement itemId="item-1" conversationId="conv-1" content="Hello world!" completed />
    </LanguageProvider>,
  );
  expect(node.textContent).toBe("Response complete: !");
  act(() => { vi.advanceTimersByTime(5000); });
  expect(node.textContent).toBe("");
});

it("does not announce a reply that was never observed while streaming", () => {
  render(
    <LanguageProvider locale="en-US">
      <AssistantResponseAnnouncement itemId="static-item" conversationId="conv-1" content="Existing history answer" completed />
    </LanguageProvider>,
  );
  expect(screen.getByRole("status").textContent).toBe("");
});

it("uses the zh-CN Codex announcements", () => {
  const view = render(
    <LanguageProvider locale="zh-CN">
      <AssistantResponseAnnouncement itemId="zh-item" conversationId="conv-zh" content="第一段" completed={false} />
    </LanguageProvider>,
  );
  expect(screen.getByRole("status").textContent).toBe("回复已开始");
  act(() => { vi.advanceTimersByTime(5000); });
  expect(screen.getByRole("status").textContent).toBe("回复：第一段");
  view.rerender(
    <LanguageProvider locale="zh-CN">
      <AssistantResponseAnnouncement itemId="zh-item" conversationId="conv-zh" content="第一段内容" completed />
    </LanguageProvider>,
  );
  expect(screen.getByRole("status").textContent).toBe("回复已完成：内容");
});

it("renders the announcement status inside the final answer section", () => {
  const view = render(
    <LanguageProvider locale="en-US">
      <FinalAnswer
        cell={answerCell("Answer body", true)}
        isStreaming
        isActive
        renderCell={() => <div>Body</div>}
        conversationId="conv-answer"
        announcementId="turn-answer"
      />
    </LanguageProvider>,
  );
  const section = view.container.querySelector(".agent-loop-final-answer");
  expect(section?.querySelector('[role="status"][data-thread-find-skip]')).toBeTruthy();
  expect(screen.getByRole("status").textContent).toBe("Response started");
});
