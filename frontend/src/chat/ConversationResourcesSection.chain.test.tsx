/* @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { useAppStore } from "../stores";
import type { ConversationResourceItem } from "./conversation-sources";
import { ConversationResourcesSection } from "./ConversationResourcesSection";

const outputs = (count: number, conversationId = "owner"): ConversationResourceItem[] => Array.from({ length: count }, (_, index) => ({
  id: `${conversationId}:${index}`, label: `report-${index}.txt`, kind: "file", source: "workspace", detail: `reports/${index}.txt`,
  messageId: "actual-answer", conversationId, workspaceRoot: "/captured", path: `reports/${index}.txt`, references: [{ messageId: "actual-answer" }],
}));

beforeEach(() => {
  localStorage.removeItem("minicode.thread-summary-panel-section-expanded-outputs");
  localStorage.removeItem("minicode.thread-summary-panel-section-expanded-sources");
  useAppStore.setState({ reducedMotion: true, isConnected: false, conversationId: "other", conversations: [], conversationHistoryPages: {}, rightStackTab: "tasks" });
});
afterEach(cleanup);

describe("resource section paging and owner", () => {
  it("starts with six outputs, reveals fifty at a time and collapses to six", () => {
    render(<ConversationResourcesSection section="outputs" items={outputs(116)} conversationId="owner" />);
    expect(screen.getAllByRole("listitem")).toHaveLength(6);
    fireEvent.click(screen.getByRole("button", { name: "再显示 50 个" }));
    expect(screen.getAllByRole("listitem")).toHaveLength(56);
    fireEvent.click(screen.getByRole("button", { name: "再显示 50 个" }));
    expect(screen.getAllByRole("listitem")).toHaveLength(106);
    fireEvent.click(screen.getByRole("button", { name: "再显示 10 个" }));
    expect(screen.getAllByRole("listitem")).toHaveLength(116);
    fireEvent.click(screen.getByRole("button", { name: "收起" }));
    expect(screen.getAllByRole("listitem")).toHaveLength(6);
  });

  it("resets the reveal count when the actual conversation owner changes", () => {
    const { rerender } = render(<ConversationResourcesSection section="outputs" items={outputs(70)} conversationId="owner" />);
    fireEvent.click(screen.getByRole("button", { name: "再显示 50 个" }));
    expect(screen.getAllByRole("listitem")).toHaveLength(56);
    rerender(<ConversationResourcesSection section="outputs" items={outputs(90, "second")} conversationId="second" />);
    expect(screen.getAllByRole("listitem")).toHaveLength(6);
    expect(screen.getAllByRole("listitem")[0].textContent).toBe("report-0.txt");
  });

  it("resets output paging after collapsing and re-expanding the section title", () => {
    render(<ConversationResourcesSection section="outputs" items={outputs(70)} conversationId="owner" />);
    fireEvent.click(screen.getByRole("button", { name: "再显示 50 个" }));
    expect(screen.getAllByRole("listitem")).toHaveLength(56);
    fireEvent.click(screen.getByRole("button", { name: "输出内容", expanded: true }));
    expect(screen.queryByRole("listitem")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /输出内容\s*70/, expanded: false }));
    expect(screen.getAllByRole("listitem")).toHaveLength(6);
  });

  it("persists section collapse across remounts", () => {
    const items = outputs(70);
    const view = render(<ConversationResourcesSection section="outputs" items={items} conversationId="owner" />);
    fireEvent.click(screen.getByRole("button", { name: "再显示 50 个" }));
    fireEvent.click(screen.getByRole("button", { name: "输出内容", expanded: true }));
    expect(screen.queryByRole("listitem")).toBeNull();
    expect(localStorage.getItem("minicode.thread-summary-panel-section-expanded-outputs")).toBe("false");
    view.unmount();
    render(<ConversationResourcesSection section="outputs" items={items} conversationId="owner" />);
    expect(screen.queryByRole("listitem")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /输出内容\s*70/, expanded: false }));
    expect(screen.getAllByRole("listitem")).toHaveLength(6);
  });

  it.each(["outputs", "sources"] as const)("shows the localized %s count only while the title is collapsed", section => {
    const title = section === "outputs" ? "输出内容" : "来源";
    render(<ConversationResourcesSection section={section} items={outputs(1234)} conversationId="owner" />);
    expect(screen.getByRole("button", { name: title, expanded: true }).querySelector(".mc-chat-context-section-count")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: title, expanded: true }));
    const collapsed = screen.getByRole("button", { name: new RegExp(`${title}\\s*1,234`), expanded: false });
    expect(collapsed.querySelector('.mc-chat-context-section-count > [aria-hidden="true"]')?.textContent).toBe("·");
    fireEvent.click(collapsed);
    expect(screen.getByRole("button", { name: title, expanded: true }).querySelector(".mc-chat-context-section-count")).toBeNull();
  });

  it("shows three sources and always opens the captured owner's View all route", () => {
    const { rerender } = render(<ConversationResourcesSection section="sources" items={outputs(8)} conversationId="owner" />);
    expect(screen.getAllByRole("listitem")).toHaveLength(3);
    fireEvent.click(screen.getByRole("button", { name: "查看全部" }));
    expect(useAppStore.getState().rightStackTab).toBe("sources:owner");
    act(() => useAppStore.setState({ rightStackTab: "tasks", conversationId: "another-active-owner" }));
    rerender(<ConversationResourcesSection section="sources" items={outputs(1, "second")} conversationId="second" />);
    expect(screen.getAllByRole("listitem")).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: "查看全部" }));
    expect(useAppStore.getState().rightStackTab).toBe("sources:second");
  });
});
