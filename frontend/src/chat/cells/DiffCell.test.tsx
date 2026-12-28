/* @vitest-environment jsdom */

import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useAppStore } from "../../stores";
import { DiffCell } from "./DiffCell";
import type { DiffCellState } from "./cell-types";
import { TranscriptReadingContext } from "../transcript-reading-state";
import * as attachmentPreview from "../open-attachment-preview";
import * as wsOutbox from "../../protocol/ws-outbox";
import * as dialogService from "../../overlays/DialogService";
import { LanguageProvider } from "../../i18n";

const cell: DiffCellState = {
  kind: "diff",
  id: "diff-all",
  status: "updated",
  files: [
    { path: "src/a.ts", patch: "diff --git a/src/a.ts b/src/a.ts\n@@ -1 +1 @@\n-oldA\n+newA", additions: 1, deletions: 1 },
    { path: "src/b.ts", patch: "diff --git a/src/b.ts b/src/b.ts\n@@ -4,0 +5 @@\n+newB", additions: 1, deletions: 0, changeType: "created" },
  ],
  summary: { added: 2, deleted: 1, modifiedFiles: 2 },
  collapsed: false,
  createdAt: 1,
};

describe("DiffCell", () => {
  beforeEach(() => {
    window.localStorage.removeItem("minicode:turn-diff-reverted:v1");
    useAppStore.setState({ workingDirectory: "", conversationId: null, activeEditorPath: null, diffReview: null, workspaceFileTabs: [] });
  });
  afterEach(() => { cleanup(); vi.restoreAllMocks(); });

  it("renders completed file rows that open review without an inline disclosure", () => {
    const { container } = render(<DiffCell cell={cell} />);
    expect(screen.getByText("已编辑 2 个文件")).toBeTruthy();
    expect(container.querySelectorAll(".diff-file-section")).toHaveLength(2);
    expect(container.querySelector(".inline-diff")).toBeNull();
    expect(screen.getByRole("button", { name: "查看变更" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "撤销" })).toBeTruthy();
    expect(container.querySelector(".diff-file-toggle")).toBeNull();
    expect(container.querySelector(".diff-file-section-body")).toBeNull();
    expect(container.querySelectorAll(".diff-file-section-header")).toHaveLength(2);
    expect(container.querySelectorAll("button.diff-file-section-header > span.diff-cell-file-path")).toHaveLength(2);
  });

  it("names a single edited file and formats completed totals in the active locale", () => {
    const single: DiffCellState = {
      ...cell,
      files: [{ ...cell.files[0], path: "/review-workspace/src/nested/a.ts", additions: 1234, deletions: 1000 }],
      summary: { added: 1234, deleted: 1000, modifiedFiles: 1 },
    };
    const { container } = render(<LanguageProvider locale="en-US">
      <DiffCell cell={single} conversationId="owner" workspaceRoot="/review-workspace" />
    </LanguageProvider>);
    expect(screen.getByText("Edited a.ts")).toBeTruthy();
    expect(container.querySelector(".diff-file-section")).toBeNull();
    expect(container.querySelector(".diff-cell-files")).toBeNull();
    expect(container.querySelectorAll(".diff-cell-hover-anchor")).toHaveLength(1);
    expect(container.querySelector(".diff-cell-header-stats .diff-cell-added")?.textContent).toBe("+1,234");
    expect(container.querySelector(".diff-cell-header-stats .diff-cell-removed")?.textContent).toBe("-1,000");
    fireEvent.click(screen.getByRole("button", { name: "View changes from this turn" }));
    expect(useAppStore.getState().diffReview).toMatchObject({ conversationId: "owner", workspaceRoot: "/review-workspace",
      selectedPath: "src/nested/a.ts", diff: single.files[0].patch, mode: "view" });
  });

  it("updates completed totals while preserving the expanded file list", () => {
    const files = Array.from({ length: 5 }, (_, index) => ({ ...cell.files[0], path: `src/${index}.ts` }));
    const summary = { added: 5, deleted: 5, modifiedFiles: 5 };
    const { container, rerender } = render(<DiffCell cell={{ ...cell, files, summary }} />);
    const firstRow = container.querySelector(".diff-file-section");
    const count = firstRow?.querySelector(".diff-cell-added");
    fireEvent.click(screen.getByRole("button", { name: "再显示 2 个文件" }));
    expect(container.querySelectorAll(".diff-file-section")).toHaveLength(5);
    expect(firstRow?.querySelector(".diff-cell-added")?.textContent).toBe("+1");
    expect(count?.hasAttribute("data-animating")).toBe(false);
    rerender(<DiffCell cell={{
      ...cell,
      files: [{ ...files[0], additions: 3 }, ...files.slice(1)],
      summary: { ...summary, added: 7 },
    }} />);
    expect(container.querySelector(".diff-file-section")).toBe(firstRow);
    expect(firstRow?.querySelector(".diff-cell-added")).toBe(count);
    expect(screen.getByRole("button", { name: "收起文件列表" }).getAttribute("aria-expanded")).toBe("true");
    expect(container.querySelectorAll(".diff-file-section")).toHaveLength(5);
    expect(container.querySelector(".inline-diff")).toBeNull();
    expect(firstRow?.querySelector(".diff-cell-added")?.textContent).toBe("+3");
    expect(container.querySelector(".diff-cell-header-stats .diff-cell-added")?.textContent).toBe("+7");
    expect(container.querySelector(".rolling-number-column")).toBeNull();
    expect(count?.querySelector(".rolling-number-old")).toBeNull();
    expect(count?.hasAttribute("data-animating")).toBe(false);
  });

  it("opens the row's real patch when clicking its statistics", () => {
    const { container } = render(<DiffCell cell={cell} conversationId="owner" workspaceRoot="/review-workspace" />);
    fireEvent.click(container.querySelectorAll(".diff-file-section-header .diff-cell-stats")[1]);
    expect(useAppStore.getState().diffReview).toMatchObject({ conversationId: "owner", workspaceRoot: "/review-workspace",
      selectedPath: "src/b.ts", diff: cell.files[1].patch, mode: "view" });
    expect(container.querySelector(".diff-file-section-body")).toBeNull();
    expect(container.querySelector(".diff-cell-hover-preview")).toBeNull();
  });

  it("retains the expanded file list after a virtual row remount without borrowing another transcript's choice", () => {
    const reading = new Map<string, unknown>();
    const files = Array.from({ length: 5 }, (_, index) => ({ ...cell.files[0], path: `src/${index}.ts` }));
    const mount = (preferences = reading) => render(<TranscriptReadingContext.Provider value={preferences}>
      <DiffCell cell={{ ...cell, files }} conversationId="A" />
    </TranscriptReadingContext.Provider>);
    let view = mount();
    fireEvent.click(screen.getByRole("button", { name: "再显示 2 个文件" }));
    expect(view.container.querySelectorAll(".diff-file-section")).toHaveLength(5);
    view.unmount();
    view = mount(new Map());
    expect(view.container.querySelectorAll(".diff-file-section")).toHaveLength(3);
    view.unmount();
    view = mount();
    expect(view.container.querySelectorAll(".diff-file-section")).toHaveLength(5);
    expect(screen.getByRole("button", { name: "收起文件列表" }).getAttribute("aria-expanded")).toBe("true");
  });

  it("keeps the file list readable without adding review, revert or inline disclosure actions", () => {
    const files = Array.from({ length: 5 }, (_, index) => ({ ...cell.files[0], path: `src/${index}.ts` }));
    const { container } = render(<DiffCell cell={{ ...cell, files }} showActions={false} />);
    expect(screen.queryByRole("button", { name: "查看变更" })).toBeNull();
    expect(screen.queryByRole("button", { name: "撤销" })).toBeNull();
    expect(container.querySelector(".diff-file-toggle")).toBeNull();
    expect(container.querySelector("button.diff-file-section-header")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "再显示 2 个文件" }));
    expect(container.querySelectorAll(".diff-file-section")).toHaveLength(5);
    expect(useAppStore.getState().diffReview).toBeNull();
  });

  it("shows three files by default and can fold the remaining file rows again", () => {
    const files = Array.from({ length: 5 }, (_,index) => ({ ...cell.files[0], path: `src/${index}.ts` }));
    const { container } = render(<DiffCell cell={{ ...cell, files }} />);
    expect(container.querySelectorAll(".diff-file-section")).toHaveLength(3);
    fireEvent.click(screen.getByRole("button", { name: "再显示 2 个文件" }));
    expect(container.querySelectorAll(".diff-file-section")).toHaveLength(5);
    fireEvent.click(screen.getByRole("button", { name: "收起文件列表" }));
    expect(container.querySelectorAll(".diff-file-section")).toHaveLength(3);
  });

  it("opens the selected file's patch rather than the first file", () => {
    useAppStore.setState({ workingDirectory: "C:/Desktop/MiniCode", conversationId: "diff-owner", workspaceFileTabs: [] });
    render(<DiffCell cell={cell} conversationId="owner" workspaceRoot="/review-workspace" />);
    fireEvent.click(screen.getByRole("button", { name: "src/b.ts" }));
    expect(useAppStore.getState().diffReview).toMatchObject({ conversationId: "owner", workspaceRoot: "/review-workspace", selectedPath: "src/b.ts", diff: cell.files[1].patch, mode: "view" });
    expect(useAppStore.getState().diffReview?.files).toMatchObject(cell.files.map(file => ({ path: file.path, patch: file.patch })));
    expect(document.querySelector(".diff-file-toggle")).toBeNull();
  });

  it.each(["metaKey", "ctrlKey"] as const)("opens the source file with %s without switching to review", modifier => {
    const preview = vi.spyOn(attachmentPreview, "openWorkspaceFilePreview").mockReturnValue(true);
    render(<DiffCell cell={cell} conversationId="owner" workspaceRoot="/review-workspace" />);
    fireEvent.click(screen.getByRole("button", { name: "src/b.ts" }), { [modifier]: true });
    expect(preview).toHaveBeenCalledWith({ path: "src/b.ts", workspaceRoot: "/review-workspace", conversationId: "owner", isPreview: false });
    expect(useAppStore.getState().diffReview).toBeNull();
    expect(document.querySelector(".diff-file-section-body")).toBeNull();
  });

  it("pins modified file opens to the captured review owner while preserving the selected diff", () => {
    useAppStore.setState({ workingDirectory: "C:/Desktop/MiniCode", conversationId: "diff-owner", workspaceFileTabs: [], diffReview: null, draft: "保留未发送草稿" });
    render(<DiffCell cell={cell} />);
    fireEvent.click(screen.getByRole("button", { name: "src/b.ts" }));
    fireEvent.click(screen.getByRole("button", { name: "src/a.ts" }), { ctrlKey: true });
    let state = useAppStore.getState();
    expect(state.workspaceFileTabs).toMatchObject([{ path: "src/a.ts", open: true, isPreview: false,
      owner: { conversationId: "diff-owner", executionCwd: "C:/Desktop/MiniCode" } }]);
    expect(state.rightStackTab).toBe(`file:${state.workspaceFileTabs[0].id}`);
    expect(state.diffReview?.selectedPath).toBe("src/b.ts");
    expect(state.draft).toBe("保留未发送草稿");
    fireEvent.click(screen.getByRole("button", { name: "src/b.ts" }), { metaKey: true });
    state = useAppStore.getState();
    expect(state.workspaceFileTabs).toMatchObject([{ path: "src/a.ts", open: true, isPreview: false },
      { path: "src/b.ts", open: true, isPreview: false, owner: { conversationId: "diff-owner" } }]);
    expect(state.rightStackTab).toBe(`file:${state.workspaceFileTabs[1].id}`);
    expect(state.diffReview?.selectedPath).toBe("src/b.ts");
    expect(state.draft).toBe("保留未发送草稿");
  });

  it("shows a renamed file's current path in the final single-file title without a duplicate row", () => {
    const { container } = render(<DiffCell cell={{ ...cell, files: [{ path: "src/new.ts", oldPath: "src/old.ts", additions: 0, deletions: 0, changeType: "renamed" }], summary: { added: 0, deleted: 0, modifiedFiles: 1 } }} />);
    expect(screen.getByText("已编辑 new.ts")).toBeTruthy();
    expect(container.querySelector(".diff-file-section")).toBeNull();
    expect(screen.queryByText("重命名")).toBeNull();
  });

  it("renders dimmed directory and primary filename parts with rotating overflow chevron", () => {
    const files = Array.from({ length: 4 }, (_, index) => ({ ...cell.files[0], path: `src/nested/${index}.ts` }));
    const { container } = render(<DiffCell cell={{ ...cell, files }} />);
    const firstPath = container.querySelector(".diff-cell-file-path");
    expect(firstPath?.querySelector(".diff-cell-file-dir")?.textContent).toBe("src/nested/");
    expect(firstPath?.querySelector(".diff-cell-file-name")?.textContent).toBe("0.ts");
    const moreBtn = screen.getByRole("button", { name: "再显示 1 个文件" });
    const moreChevron = moreBtn.querySelector(".diff-cell-more-chevron");
    expect(moreChevron?.getAttribute("data-expanded")).toBe("false");
    fireEvent.click(moreBtn);
    expect(moreChevron?.getAttribute("data-expanded")).toBe("true");
  });

  it("W9FDR-09: displays single-file rename origin, persists reverted state across remounts, and requires explicit partial confirmation", async () => {
    const renamedSingle: DiffCellState = {
      ...cell,
      files: [{ path: "src/new.ts", oldPath: "src/old.ts", patch: cell.files[0].patch, additions: 1, deletions: 1, changeType: "renamed" }],
      summary: { added: 1, deleted: 1, modifiedFiles: 1 },
    };
    const { container, unmount } = render(<DiffCell cell={renamedSingle} />);
    expect(screen.getByText("已编辑 new.ts")).toBeTruthy();
    expect(container.querySelector(".diff-cell-rename-origin")?.textContent).toContain("src/old.ts → src/new.ts");
    unmount();

    useAppStore.setState({ workingDirectory: "/repo", conversationId: "conv-1" });
    vi.spyOn(dialogService, "showConfirm").mockResolvedValue(true);
    const sendSpy = vi.spyOn(wsOutbox, "sendClientCommandAwaitResult")
      .mockResolvedValueOnce({
        type: "command_result",
        command: "diff.git_revert_patch",
        level: "error",
        message: "patch conflict",
        data: {
          status: "conflict",
          ok: false,
          applied: [],
          applicable: ["src/a.ts"],
          partial_available: true,
          skipped: [],
          conflicts: [{ path: "src/b.ts", reason: "hunk failed" }],
        },
      } as never)
      .mockResolvedValueOnce({
        type: "command_result",
        command: "diff.git_revert_patch",
        level: "error",
        message: "partial revert",
        data: {
          status: "partial",
          ok: false,
          applied: ["src/a.ts"],
          applicable: [],
          partial_available: false,
          skipped: [],
          conflicts: [{ path: "src/b.ts", reason: "hunk failed" }],
        },
      } as never);

    const view = render(<DiffCell cell={cell} conversationId="conv-1" workspaceRoot="/repo" />);
    fireEvent.click(screen.getByRole("button", { name: "撤销" }));
    await waitFor(() => {
      expect(screen.getByRole("dialog")).toBeTruthy();
    });
    expect(sendSpy).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ type: "diff.git_revert_patch", allow_partial: false }),
      "diff.git_revert_patch",
    );
    // Atomic conflict keeps reverted=false until user explicitly opts into partial apply
    expect(screen.getByRole("button", { name: "撤销" })).toBeTruthy();
    const partialBtn = screen.getByRole("button", { name: /仅撤销无冲突文件/ });
    fireEvent.click(partialBtn);
    await waitFor(() => {
      expect(sendSpy).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({ type: "diff.git_revert_patch", allow_partial: true }),
        "diff.git_revert_patch",
      );
    });
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "重新应用" })).toBeTruthy();
    });
    // Fresh remount without TranscriptReadingContext still restores persisted reverted state from localStorage
    view.unmount();
    render(<DiffCell cell={cell} conversationId="conv-1" workspaceRoot="/repo" />);
    expect(screen.getByRole("button", { name: "重新应用" })).toBeTruthy();
  });

  it("closes outcome dialog on Escape (guarding IME and defaultPrevented) and restores focus to trigger", async () => {
    useAppStore.setState({ conversationId: "conv-esc", workingDirectory: "/repo" });
    vi.spyOn(dialogService, "showConfirm").mockResolvedValue(true);
    vi.spyOn(wsOutbox, "sendClientCommandAwaitResult").mockResolvedValueOnce({
      type: "command_result",
      command: "diff.git_revert_patch",
      level: "error",
      message: "partial revert",
      data: {
        status: "conflict",
        ok: false,
        applied: [],
        applicable: [],
        partial_available: false,
        skipped: [],
        conflicts: [{ path: "src/b.ts", reason: "hunk failed" }],
      },
    } as never);

    const parentSpy = vi.fn();
    render(
      <div onKeyDown={parentSpy}>
        <DiffCell cell={cell} conversationId="conv-esc" workspaceRoot="/repo" />
      </div>,
    );
    const undoBtn = screen.getByRole("button", { name: "撤销" });
    undoBtn.focus();
    fireEvent.click(undoBtn);
    const dialog = await screen.findByRole("dialog");
    const closeBtn = within(dialog).getByRole("button", { name: "关闭" });
    closeBtn.focus();

    // IME composing Escape does not close or bubble
    const imeEsc = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    Object.defineProperty(imeEsc, "isComposing", { value: true });
    closeBtn.dispatchEvent(imeEsc);
    expect(screen.getByRole("dialog")).toBeTruthy();
    expect(parentSpy).not.toHaveBeenCalled();

    // defaultPrevented Escape does not close
    const prevented = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    prevented.preventDefault();
    closeBtn.dispatchEvent(prevented);
    expect(screen.getByRole("dialog")).toBeTruthy();

    // Normal Escape closes, prevents default, stops propagation, and restores focus to undo button
    parentSpy.mockClear();
    const esc = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    closeBtn.dispatchEvent(esc);
    expect(esc.defaultPrevented).toBe(true);
    expect(parentSpy).not.toHaveBeenCalled();
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(undoBtn));
  });
});
