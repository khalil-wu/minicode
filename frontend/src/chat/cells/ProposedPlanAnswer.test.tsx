/* @vitest-environment jsdom */
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ProposedPlanAnswer } from "./ProposedPlanAnswer";
import { proposedPlanParts } from "../../lib/proposed-plan";
import {
  clearPlanSidePanelsForConversation,
  getPlanSidePanelContent,
  getPlanSidePanelEntry,
  openPlanSidePanel,
  planSidePanelTabId,
  resetPlanSidePanels,
  resolvePlanSidePanelKey,
} from "../../lib/plan-side-panel";
import { useAppStore } from "../../stores";
import { ProposedPlanSidePanel } from "../../panels/ProposedPlanSidePanel";

const copyTextMock = vi.fn<() => Promise<boolean>>(() => Promise.resolve(true));
vi.mock("../../lib/clipboard", () => ({
  copyText: (...args: unknown[]) => copyTextMock(...(args as [])),
}));
vi.mock("../messages/MarkdownRenderer", () => ({
  MarkdownRenderer: ({ content }: { content: string }) => <div>{content}</div>,
}));

const planBody = "## 修改计划\n\n1. 修正调用链。\n2. 验证真实任务。";
const content = `先核对目标。\n<proposed_plan>\n${planBody}\n</proposed_plan>\n确认后可以实施。`;

beforeEach(() => {
  copyTextMock.mockClear();
  resetPlanSidePanels();
  useAppStore.setState({
    rightPanelOpen: false,
    rightStackTab: "tasks",
  });
});

afterEach(() => {
  cleanup();
  resetPlanSidePanels();
  vi.restoreAllMocks();
});

describe("source proposed-plan answer projection", () => {
  it("renders the complete plan, surrounding text, and the 3 completed plan actions", () => {
    const { container } = render(
      <ProposedPlanAnswer
        content={content}
        conversationId="plan-owner"
        turnId="turn-1"
        workspaceRoot="C:/project"
      />,
    );
    expect(screen.queryByText(/<proposed_plan>/)).toBeNull();
    expect(screen.getByText("先核对目标。")).toBeTruthy();
    expect(screen.getByText("确认后可以实施。")).toBeTruthy();
    expect(screen.getByText(/修正调用链/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "执行计划" })).toBeNull();

    const actionButtons = Array.from(container.querySelectorAll(".assistant-proposed-plan-actions button"));
    expect(actionButtons.map((btn) => btn.getAttribute("aria-label"))).toEqual([
      "下载方案",
      "复制方案",
      "在侧栏中打开方案",
      "展开方案摘要",
    ]);
    expect(container.querySelector("button.assistant-proposed-plan-title")?.textContent).toBe("方案");
    const preview = container.querySelector(".assistant-proposed-plan-preview")!;
    expect(preview.getAttribute("data-collapsed")).toBe("true");
    expect(preview.classList.contains("is-collapsed")).toBe(true);
    const collapseToggle = container.querySelector('[data-testid="proposed-plan-collapse-toggle"]') as HTMLButtonElement;
    expect(collapseToggle.getAttribute("aria-expanded")).toBe("false");
    expect(collapseToggle.getAttribute("title")).toBe("展开");
    // Codex plan summary: the clamped preview exposes "Expand plan" and the header toggles collapse/expand.
    const expandButton = container.querySelector('[data-testid="proposed-plan-expand-btn"]') as HTMLButtonElement;
    expect(expandButton.textContent).toBe("展开计划");
    fireEvent.click(expandButton);
    expect(preview.getAttribute("data-collapsed")).toBe("false");
    expect(preview.classList.contains("is-collapsed")).toBe(false);
    expect(container.querySelector("button.assistant-proposed-plan-preview-overlay")).toBeNull();
    expect(collapseToggle.getAttribute("aria-expanded")).toBe("true");
    expect(collapseToggle.getAttribute("aria-label")).toBe("折叠方案摘要");
    expect(collapseToggle.getAttribute("title")).toBe("折叠");
    fireEvent.click(collapseToggle);
    expect(preview.getAttribute("data-collapsed")).toBe("true");
    expect(collapseToggle.getAttribute("aria-label")).toBe("展开方案摘要");
    expect(collapseToggle.getAttribute("title")).toBe("展开");
    const previewOverlay = container.querySelector("button.assistant-proposed-plan-preview-overlay") as HTMLButtonElement | null;
    expect(previewOverlay).not.toBeNull();
    fireEvent.click(previewOverlay!);
    expect(useAppStore.getState().rightPanelOpen).toBe(true);
    const expectedTab = planSidePanelTabId(
      resolvePlanSidePanelKey({
        conversationId: "plan-owner",
        turnId: "turn-1",
        content: planBody,
      }),
    );
    expect(useAppStore.getState().rightStackTab).toBe(expectedTab);
  });

  it("downloads PLAN.md and copies only the plan markdown between tags", async () => {
    let capturedBlob: Blob | null = null;
    const createObjectURL = vi.spyOn(URL, "createObjectURL").mockImplementation((blob) => {
      capturedBlob = blob as Blob;
      return "blob:plan-download";
    });
    const revokeObjectURL = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
    const originalCreateElement = document.createElement.bind(document);
    let createdAnchor: HTMLAnchorElement | null = null;
    vi.spyOn(document, "createElement").mockImplementation(((tagName: string, options?: ElementCreationOptions) => {
      const el = originalCreateElement(tagName, options);
      if (tagName.toLowerCase() === "a") createdAnchor = el as HTMLAnchorElement;
      return el;
    }) as typeof document.createElement);

    render(
      <ProposedPlanAnswer
        content={content}
        conversationId="plan-owner"
        turnId="turn-download"
        workspaceRoot="C:/project"
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "下载方案" }));
    expect(createObjectURL).toHaveBeenCalledTimes(1);
    expect(clickSpy).toHaveBeenCalledTimes(1);
    // Deferred revocation avoids cancelling asynchronous Electron/Chromium downloads
    expect(revokeObjectURL).not.toHaveBeenCalled();
    await waitFor(() => expect(revokeObjectURL).toHaveBeenCalledWith("blob:plan-download"), { timeout: 2000 });
    expect(createdAnchor?.download).toBe("PLAN.md");
    expect(capturedBlob).not.toBeNull();
    expect(capturedBlob!.type).toContain("text/markdown");
    expect(await capturedBlob!.text()).toBe(planBody);

    fireEvent.click(screen.getByRole("button", { name: "复制方案" }));
    await waitFor(() => {
      expect(copyTextMock).toHaveBeenCalledWith(planBody, "方案");
    });
  });

  it("opens and closes the plan in the right side panel via button, title click, and reopened card", () => {
    const namespacedKey = "conv_3bd3a88050d1:turn_7c1e8f8dd8d7";
    const view = render(
      <>
        <ProposedPlanAnswer
          content={content}
          conversationId="conv_3bd3a88050d1"
          turnId="turn_7c1e8f8dd8d7"
          workspaceRoot="/tmp/orchard"
        />
        <ProposedPlanSidePanel
          planKey={namespacedKey}
          onClose={() => {
            useAppStore.setState({ rightPanelOpen: false, rightStackTab: "tasks" });
          }}
        />
      </>,
    );

    // Open via action button
    fireEvent.click(screen.getByRole("button", { name: "在侧栏中打开方案" }));
    expect(useAppStore.getState().rightPanelOpen).toBe(true);
    expect(useAppStore.getState().rightStackTab).toBe(`plan:${namespacedKey}`);

    const entry = getPlanSidePanelEntry(namespacedKey);
    expect(entry).toMatchObject({
      key: namespacedKey,
      tabId: `plan:${namespacedKey}`,
      conversationId: "conv_3bd3a88050d1",
      planKey: "turn_7c1e8f8dd8d7",
      cwd: "/tmp/orchard",
      content: planBody,
      open: true,
    });

    const card = view.container.querySelector(".assistant-proposed-plan");
    expect(card?.getAttribute("data-side-panel-open")).toBe("true");
    // Card now exposes close-side-panel action and hides the 3 open-state buttons inside the card
    const cardCloseBtn = card?.querySelector('button[aria-label="关闭方案侧栏"]') as HTMLButtonElement | null;
    expect(cardCloseBtn).not.toBeNull();
    expect(card?.querySelector('button[aria-label="在侧栏中打开方案"]')).toBeNull();

    // Clicking the opened preview closes the side panel tab and releases memory
    fireEvent.click(cardCloseBtn!);
    expect(useAppStore.getState().rightPanelOpen).toBe(false);
    expect(useAppStore.getState().rightStackTab).toBe("tasks");
    expect(card?.getAttribute("data-side-panel-open")).toBe("false");
    expect(getPlanSidePanelEntry(namespacedKey)).toBeUndefined();

    // Reopening from persisted thread and clicking the plan title also opens the side panel
    view.unmount();
    const reopened = render(
      <ProposedPlanAnswer
        content={content}
        conversationId="conv_3bd3a88050d1"
        turnId="turn_7c1e8f8dd8d7"
        workspaceRoot="/tmp/orchard"
      />,
    );
    fireEvent.click(reopened.getByText("方案"));
    expect(useAppStore.getState().rightPanelOpen).toBe(true);
    expect(useAppStore.getState().rightStackTab).toBe(`plan:${namespacedKey}`);
  });

  it("W6FE2-08: namespaces identical turnIds per conversation and releases conversation entries on cleanup", () => {
    const keyA = resolvePlanSidePanelKey({ conversationId: "conv-a", turnId: "turn-1", content: "Plan A" });
    const keyB = resolvePlanSidePanelKey({ conversationId: "conv-b", turnId: "turn-1", content: "Plan B" });
    expect(keyA).not.toBe(keyB);
    openPlanSidePanel({ key: keyA, conversationId: "conv-a", title: "A", content: "Plan A" });
    openPlanSidePanel({ key: keyB, conversationId: "conv-b", title: "B", content: "Plan B" });
    expect(getPlanSidePanelEntry(keyA)?.content).toBe("Plan A");
    expect(getPlanSidePanelEntry(keyB)?.content).toBe("Plan B");

    clearPlanSidePanelsForConversation("conv-b");
    expect(getPlanSidePanelEntry(keyB)).toBeUndefined();
    expect(getPlanSidePanelEntry(keyA)?.content).toBe("Plan A");
    expect(useAppStore.getState().rightStackTab).toBe("tasks");

    resetPlanSidePanels();
    expect(getPlanSidePanelEntry(keyA)).toBeUndefined();
  });

  it("hides completed actions and retains original output for streaming or interrupted plans", () => {
    const partial = "<proposed_plan>\n1. 未完成步骤";
    const view = render(<ProposedPlanAnswer content={partial} isStreaming conversationId="plan-owner" turnId="turn-2" />);
    expect(screen.getByText("正在制定方案")).toBeTruthy();
    expect(screen.queryAllByRole("button")).toEqual([]);
    view.rerender(<ProposedPlanAnswer content={partial} failed conversationId="plan-owner" turnId="turn-2" />);
    expect(screen.getByText("方案未完整生成")).toBeTruthy();
    expect(screen.queryAllByRole("button")).toEqual([]);
    expect(view.container.querySelector("pre")?.textContent).toBe(partial);
  });

  it("W6FE1-12: edits plan markdown in the side panel and syncs inline card, preview, copy, and download", async () => {
    const namespacedKey = resolvePlanSidePanelKey({
      conversationId: "conv-edit",
      turnId: "turn-edit",
      content: planBody,
    });
    const editedPlan = "## 修改计划（已编辑）\n\n1. 侧栏编辑同步回内联卡片。\n2. 验证复制与 PLAN.md 下载。";

    let capturedBlob: Blob | null = null;
    vi.spyOn(URL, "createObjectURL").mockImplementation((blob) => {
      capturedBlob = blob as Blob;
      return "blob:plan-edited";
    });
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});

    const view = render(
      <>
        <ProposedPlanAnswer
          content={content}
          conversationId="conv-edit"
          turnId="turn-edit"
          workspaceRoot="/tmp/orchard"
        />
        <ProposedPlanSidePanel
          planKey={namespacedKey}
          onClose={() => {
            useAppStore.setState({ rightPanelOpen: false, rightStackTab: "tasks" });
          }}
        />
      </>,
    );

    fireEvent.click(screen.getByRole("button", { name: "在侧栏中打开方案" }));
    expect(useAppStore.getState().rightStackTab).toBe(planSidePanelTabId(namespacedKey));

    const editToggle = screen.getByRole("button", { name: "编辑方案" });
    expect(editToggle.getAttribute("aria-pressed")).toBe("false");
    fireEvent.click(editToggle);

    const previewToggle = screen.getByRole("button", { name: "预览方案" });
    expect(previewToggle.getAttribute("aria-pressed")).toBe("true");
    const editor = screen.getByRole("textbox", { name: "编辑方案内容" }) as HTMLTextAreaElement;
    expect(editor.value).toBe(planBody);

    fireEvent.change(editor, { target: { value: editedPlan } });
    expect(getPlanSidePanelEntry(namespacedKey)?.content).toBe(editedPlan);

    // Inline card immediately mirrors edited content
    const inlineCard = view.container.querySelector(".assistant-proposed-plan");
    expect(inlineCard?.textContent).toContain("侧栏编辑同步回内联卡片");

    // Copy & download from side panel emit the edited content
    const sidePanel = view.container.querySelector(".proposed-plan-side-panel")!;
    fireEvent.click(sidePanel.querySelector('button[aria-label="复制方案"]')!);
    await waitFor(() => {
      expect(copyTextMock).toHaveBeenCalledWith(editedPlan, "方案");
    });

    fireEvent.click(sidePanel.querySelector('button[aria-label="下载方案"]')!);
    expect(capturedBlob).not.toBeNull();
    expect(await capturedBlob!.text()).toBe(editedPlan);

    // Escape exits edit mode back to rendered preview with updated content
    fireEvent.keyDown(editor, { key: "Escape" });
    expect(screen.queryByRole("textbox", { name: "编辑方案内容" })).toBeNull();
    expect(sidePanel.getAttribute("data-editing")).toBe("false");
    expect(sidePanel.textContent).toContain("侧栏编辑同步回内联卡片");

    // Closing the side panel releases the open panel entry while preserving edited content on the inline card
    const cardCloseBtn = inlineCard?.querySelector('button[aria-label="关闭方案侧栏"]') as HTMLButtonElement | null;
    expect(cardCloseBtn).not.toBeNull();
    fireEvent.click(cardCloseBtn!);
    expect(getPlanSidePanelEntry(namespacedKey)).toBeUndefined();
    expect(getPlanSidePanelContent(namespacedKey)).toBe(editedPlan);
    expect(inlineCard?.textContent).toContain("侧栏编辑同步回内联卡片");

    // Reopening from the inline card restores the edited plan content in the side panel
    fireEvent.click(screen.getByRole("button", { name: "在侧栏中打开方案" }));
    expect(getPlanSidePanelEntry(namespacedKey)?.content).toBe(editedPlan);

    // Conversation cleanup releases both open entry and edited override
    clearPlanSidePanelsForConversation("conv-edit");
    expect(getPlanSidePanelEntry(namespacedKey)).toBeUndefined();
    expect(getPlanSidePanelContent(namespacedKey)).toBeUndefined();
  });

  it("does not treat fenced examples or unrelated XML as a proposed plan", () => {
    expect(proposedPlanParts("```xml\n<proposed_plan>\nexample\n</proposed_plan>\n```")).toBeNull();
    expect(proposedPlanParts("<other>\nordinary assistant text\n</other>")).toBeNull();
  });
});
