/* @vitest-environment jsdom */
import { loadConversationMenu } from "./ConversationMenu";

// These action suites use a ready interaction module; cold ownership is covered separately.
beforeAll(async () => { await loadConversationMenu(); });

import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeAll, afterEach, describe, expect, it, vi } from "vitest";
import { useState } from "react";
import { showPrompt } from "../overlays/DialogService";
import { SessionRow } from "./SessionRow";

const callbacks = {
  onSwitch: vi.fn(),
  onSetMenuFor: vi.fn(),
  onStartRename: vi.fn(),
  onCommitRename: vi.fn(),
  onCancelRename: vi.fn(),
  onSetRenameValue: vi.fn(),
  onArchive: vi.fn(),
  onCopyLink: vi.fn(),
  onCopyMarkdown: vi.fn(),
  onDelete: vi.fn(),
  onHandoff: vi.fn(),
  onReveal: vi.fn(),
  onCopy: vi.fn(),
  onPin: vi.fn(), onReadState: vi.fn(), onProjectChange: vi.fn(), currentProject: "", projectOptions: [],
};

describe("SessionRow hydration status", () => {
  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it("leaves the native text context menu available while the conversation title is being edited", () => {
    render(<SessionRow conversation={{ id: "renaming-owner", title: "Original title", updatedAt: "today" }}
      sessionStatus="idle" active={false} menuOpen={false} renaming renameValue="Unsubmitted title" waitingLabel={null} {...callbacks} />);
    const input = screen.getByRole("textbox", { name: "重命名 Original title" });
    expect(fireEvent.contextMenu(input, { clientX: 50, clientY: 60 })).toBe(true);
    expect(fireEvent.keyDown(input, { key: "ContextMenu" })).toBe(true);
    expect(callbacks.onSetMenuFor).not.toHaveBeenCalled();
    expect(callbacks.onCommitRename).not.toHaveBeenCalled();
    expect(input).toHaveProperty("value", "Unsubmitted title");
  });

  it.each([
    { label: "重命名", action: callbacks.onStartRename, args: ["menu-owner", "Menu owner", "recent:menu-owner"] },
    { label: "移到本地工作区", action: callbacks.onHandoff, args: ["menu-owner", "local"] },
    { label: "归档", action: callbacks.onArchive, args: ["menu-owner", true] },
  ])("dismisses the original menu once before $label", ({ label, action, args }) => {
    function MenuRow() {
      const [menuFor, setMenuFor] = useState<string | null>(null);
      return <SessionRow {...callbacks} rowId="recent:menu-owner"
        conversation={{ id: "menu-owner", title: "Menu owner", updatedAt: "today", gitIsolated: true }}
        sessionStatus="idle" active={false} menuOpen={menuFor === "recent:menu-owner"}
        renaming={false} renameValue="" waitingLabel={null}
        onSetMenuFor={id => { callbacks.onSetMenuFor(id); setMenuFor(id); }} />;
    }
    render(<MenuRow />);
    fireEvent.click(screen.getByRole("button", { name: "会话操作" }));
    callbacks.onSetMenuFor.mockClear();

    fireEvent.click(screen.getByRole("menuitem", { name: label, exact: true }));

    expect(callbacks.onSetMenuFor).toHaveBeenCalledExactlyOnceWith(null);
    expect(action).toHaveBeenCalledExactlyOnceWith(...args);
    expect(callbacks.onSetMenuFor.mock.invocationCallOrder[0]).toBeLessThan(action.mock.invocationCallOrder[0]);
    expect(screen.queryByRole("menu")).toBeNull();
    expect(callbacks.onSwitch).not.toHaveBeenCalled();
  });

  it.each([false, true])("animates a real running row with active=%s", (active) => {
    render(<SessionRow
      conversation={{ id: "live", title: "Live task", updatedAt: "2026-10-08T00:00:00Z" }}
      sessionStatus="running"
      active={active}
      menuOpen={false}
      renaming={false}
      renameValue=""
      waitingLabel={null}
      {...callbacks}
    />);

    const indicator = screen.getByLabelText("任务运行中");
    expect(indicator.classList.contains("session-status-spinner")).toBe(true);
    expect(indicator.classList.contains("mc-session-status-active")).toBe(false);
  });

  it("does not add a running indicator to an idle conversation", () => {
    render(
      <SessionRow
        conversation={{
          id: "conv-1",
          title: "Audit",
          updatedAt: "2026-08-15T00:00:00Z",
        }}
        sessionStatus="idle"
        active
        deleting={false}
        menuOpen={false}
        renaming={false}
        renameValue=""
        waitingLabel={null}
        {...callbacks}
      />,
    );

    expect(screen.queryByLabelText("正在恢复会话上下文")).toBeNull();
    expect(screen.queryByLabelText("任务运行中")).toBeNull();
  });

  it("shows only the conversation title even when summary metadata exists", () => {
    render(
      <SessionRow
        conversation={{
          id: "conv-summary",
          title: "MiniCode release audit",
          updatedAt: "2026-08-15T00:00:00Z",
          summary: "User: audit all agents | Assistant: event contracts aligned",
        }}
        sessionStatus="idle"
        active={false}
        deleting={false}
        menuOpen={false}
        renaming={false}
        renameValue=""
        waitingLabel={null}
        {...callbacks}
      />,
    );

    expect(screen.getByRole("button", { name: "MiniCode release audit" })).toBeTruthy();
    expect(screen.queryByText("audit all agents · event contracts aligned")).toBeNull();
    expect(screen.queryByText(/User:|Assistant:/)).toBeNull();
  });

  it("makes a deleting conversation visibly pending and non-interactive", () => {
    render(
      <SessionRow
        conversation={{
          id: "conv-delete",
          title: "Delete me",
          updatedAt: "2026-08-15T00:00:00Z",
        }}
        sessionStatus="running"
        active={false}
        deleting
        menuOpen={false}
        renaming={false}
        renameValue=""
        waitingLabel={null}
        {...callbacks}
      />,
    );

    expect(screen.queryByLabelText("正在删除会话")).toBeNull();
    expect(screen.queryByLabelText("任务运行中")).toBeNull();
    expect((screen.getByRole("button", { name: "Delete me" }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole("button", { name: "会话操作" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("switches the active conversation on normal and modified clicks", () => {
    render(
      <SessionRow
        conversation={{ id: "conv-b", title: "Task B", updatedAt: "2026-08-15T00:00:00Z" }}
        sessionStatus="idle"
        active={false}
        menuOpen={false}
        renaming={false}
        renameValue=""
        waitingLabel={null}
        {...callbacks}
      />,
    );

    const row = screen.getByRole("button", { name: "Task B" });
    fireEvent.click(row);
    fireEvent.click(row, { ctrlKey: true });
    fireEvent.click(row, { metaKey: true });
    expect(callbacks.onSwitch).toHaveBeenCalledTimes(3);
    expect(callbacks.onSwitch).toHaveBeenCalledWith("conv-b", "conv-b");
  });

  it("does not re-render an unchanged row when another row menu changes", () => {
    let unchangedTitleReads = 0;
    const firstConversation = {
      id: "conv-first",
      title: "First task",
      updatedAt: "2026-08-15T00:00:00Z",
    };
    const unchangedConversation = {
      id: "conv-unchanged",
      get title() {
        unchangedTitleReads += 1;
        return "Unchanged task";
      },
      updatedAt: "2026-08-15T00:00:01Z",
    };
    const renderRows = (firstMenuOpen: boolean) => (
      <>
        <SessionRow
          conversation={firstConversation}
          sessionStatus="idle"
          active={false}
          deleting={false}
          menuOpen={firstMenuOpen}
          renaming={false}
          renameValue=""
          waitingLabel={null}
          {...callbacks}
        />
        <SessionRow
          conversation={unchangedConversation}
          sessionStatus="idle"
          active={false}
          deleting={false}
          menuOpen={false}
          renaming={false}
          renameValue=""
          waitingLabel={null}
          {...callbacks}
        />
      </>
    );
    const { rerender } = render(renderRows(false));
    const readsAfterInitialRender = unchangedTitleReads;

    rerender(renderRows(true));

    expect(unchangedTitleReads).toBe(readsAfterInitialRender);
  });

  it("routes menu rename to onRenameFromMenu while keeping double-click inline rename on onStartRename", () => {
    const onRenameFromMenu = vi.fn();
    function MenuRow() {
      const [menuFor, setMenuFor] = useState<string | null>(null);
      return <SessionRow {...callbacks} rowId="recent:menu-owner"
        conversation={{ id: "menu-owner", title: "Menu owner", updatedAt: "today" }}
        sessionStatus="idle" active={false} menuOpen={menuFor === "recent:menu-owner"}
        renaming={false} renameValue="" waitingLabel={null}
        onSetMenuFor={setMenuFor} onRenameFromMenu={onRenameFromMenu} />;
    }
    render(<MenuRow />);
    fireEvent.click(screen.getByRole("button", { name: "会话操作" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "重命名", exact: true }));
    expect(onRenameFromMenu).toHaveBeenCalledExactlyOnceWith("menu-owner", "Menu owner", "recent:menu-owner");
    expect(callbacks.onStartRename).not.toHaveBeenCalled();

    fireEvent.doubleClick(screen.getByText("Menu owner"));
    expect(callbacks.onStartRename).toHaveBeenCalledExactlyOnceWith("menu-owner", "Menu owner", "recent:menu-owner");
    expect(onRenameFromMenu).toHaveBeenCalledTimes(1);
  });

  it("uses PromptDialog for menu rename without blur submit and preserves Escape/backdrop/IME guards", async () => {
    const committed: Array<{ id: string; next: string }> = [];
    function DialogRow() {
      const [menuFor, setMenuFor] = useState<string | null>(null);
      return <SessionRow {...callbacks} rowId="recent:menu-owner"
        conversation={{ id: "menu-owner", title: "Menu owner", updatedAt: "today" }}
        sessionStatus="idle" active={false} menuOpen={menuFor === "recent:menu-owner"}
        renaming={false} renameValue="" waitingLabel={null}
        onSetMenuFor={setMenuFor}
        onRenameFromMenu={(id, currentTitle) => {
          void showPrompt({
            title: "重命名聊天",
            message: "聊天名称",
            defaultValue: currentTitle,
            confirmLabel: "保存",
            allowEmpty: true,
          }).then(next => {
            if (next !== null) committed.push({ id, next });
          });
        }} />;
    }
    render(<DialogRow />);
    const opener = screen.getByRole("button", { name: "会话操作" });

    // Blur and Escape do not submit; Escape restores focus to opener
    fireEvent.click(opener);
    fireEvent.click(screen.getByRole("menuitem", { name: "重命名", exact: true }));
    const dialog1 = await screen.findByRole("dialog", { name: "重命名聊天" });
    const input1 = screen.getByRole("textbox", { name: "聊天名称" }) as HTMLInputElement;
    expect(input1.value).toBe("Menu owner");
    fireEvent.change(input1, { target: { value: "Edited then blurred" } });
    fireEvent.blur(input1);
    expect(screen.getByRole("dialog", { name: "重命名聊天" })).toBe(dialog1);
    expect(committed).toEqual([]);
    fireEvent.keyDown(input1, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "重命名聊天" })).toBeNull());
    expect(committed).toEqual([]);
    await waitFor(() => expect(document.activeElement).toBe(opener));

    // Backdrop dismiss does not submit
    fireEvent.click(opener);
    fireEvent.click(screen.getByRole("menuitem", { name: "重命名", exact: true }));
    await screen.findByRole("dialog", { name: "重命名聊天" });
    fireEvent.click(document.querySelector(".mc-dialog-backdrop") as HTMLElement);
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "重命名聊天" })).toBeNull());
    expect(committed).toEqual([]);

    // Cancel button does not submit
    fireEvent.click(opener);
    fireEvent.click(screen.getByRole("menuitem", { name: "重命名", exact: true }));
    await screen.findByRole("dialog", { name: "重命名聊天" });
    fireEvent.click(screen.getByRole("button", { name: "取消" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "重命名聊天" })).toBeNull());
    expect(committed).toEqual([]);

    // IME Enter does not submit; real Enter submits and restores focus
    fireEvent.click(opener);
    fireEvent.click(screen.getByRole("menuitem", { name: "重命名", exact: true }));
    await screen.findByRole("dialog", { name: "重命名聊天" });
    const input2 = screen.getByRole("textbox", { name: "聊天名称" });
    fireEvent.change(input2, { target: { value: "Dialog Enter Title" } });
    fireEvent.keyDown(input2, { key: "Enter", isComposing: true });
    fireEvent.keyDown(input2, { key: "Enter", keyCode: 229 });
    expect(screen.getByRole("dialog", { name: "重命名聊天" })).toBeTruthy();
    expect(committed).toEqual([]);
    fireEvent.keyDown(input2, { key: "Enter" });
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "重命名聊天" })).toBeNull());
    expect(committed).toEqual([{ id: "menu-owner", next: "Dialog Enter Title" }]);
    await waitFor(() => expect(document.activeElement).toBe(opener));

    // Confirm button submits
    fireEvent.click(opener);
    fireEvent.click(screen.getByRole("menuitem", { name: "重命名", exact: true }));
    await screen.findByRole("dialog", { name: "重命名聊天" });
    fireEvent.change(screen.getByRole("textbox", { name: "聊天名称" }), { target: { value: "Dialog Button Title" } });
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "重命名聊天" })).toBeNull());
    expect(committed).toEqual([
      { id: "menu-owner", next: "Dialog Enter Title" },
      { id: "menu-owner", next: "Dialog Button Title" },
    ]);
  });

  it("W10ICO-09: renders semantic waiting pills without Clock3, shows error indicator, and wires one-click hover Archive", () => {
    const onArchive = vi.fn();
    const { container, rerender } = render(
      <SessionRow
        conversation={{ id: "s-approval", title: "Deploy check", updatedAt: "today" }}
        sessionStatus="waiting"
        active={false}
        menuOpen={false}
        renaming={false}
        renameValue=""
        waitingLabel="等待权限确认"
        waitingKind="approval"
        {...callbacks}
        onArchive={onArchive}
      />,
    );
    expect(container.querySelector("svg.lucide-clock-3")).toBeNull();
    const approvalPill = container.querySelector<HTMLElement>(".mc-session-status-pill");
    expect(approvalPill?.dataset.waitingKind).toBe("approval");
    expect(approvalPill?.textContent).toContain("待批准");

    const archiveBtn = container.querySelector<HTMLButtonElement>(".session-row-archive button")!;
    expect(archiveBtn).toBeTruthy();
    expect(archiveBtn.querySelector('svg[data-source-icon="archive-light-16"]')).toBeTruthy();
    fireEvent.click(archiveBtn);
    expect(onArchive).toHaveBeenCalledExactlyOnceWith("s-approval", true);

    rerender(
      <SessionRow
        conversation={{ id: "s-error", title: "Failed run", updatedAt: "today" }}
        sessionStatus="error"
        active={false}
        menuOpen={false}
        renaming={false}
        renameValue=""
        waitingLabel={null}
        {...callbacks}
        onArchive={onArchive}
      />,
    );
    expect(container.querySelector('svg.mc-session-status-error[data-source-icon="circle-exclamation-mark-light-16"]')).toBeTruthy();
  });

  it("AUDIT261204-W10ICO-10: opens flicker-proof TaskRowHoverCard with metadata, supports click-to-rename inline commit, and closes on menu or Escape", async () => {
    vi.useFakeTimers();
    const onInlineRename = vi.fn();
    try {
      const { container } = render(
        <SessionRow
          conversation={{
            id: "hover-conv",
            title: "Very long thread title that gets clipped inside a narrow sidebar column",
            updatedAt: "2026-12-04T10:30:00Z",
            workspaceRoot: "/Users/dev/MiniCode",
            gitBranch: "codex/wave10",
            gitIsolated: true,
            environment: "local",
            summary: "User: Fix hover card | Assistant: Implemented Codex 26.1123 preview card",
            hasUnreadTurn: true,
          }}
          sessionStatus="idle"
          active={false}
          menuOpen={false}
          renaming={false}
          renameValue=""
          waitingLabel={null}
          projectName="MiniCode"
          {...callbacks}
          onInlineRename={onInlineRename}
        />,
      );

      const row = container.querySelector<HTMLElement>('[data-session-row="true"]')!;
      // Not shown before hover delay elapses
      fireEvent.pointerEnter(row);
      act(() => { vi.advanceTimersByTime(250); });
      expect(screen.queryByTestId("session-row-hover-card")).toBeNull();

      // Opens after 350ms delay
      act(() => { vi.advanceTimersByTime(120); });
      const card = screen.getByTestId("session-row-hover-card");
      expect(card.textContent).toContain("Very long thread title that gets clipped inside a narrow sidebar column");
      expect(card.querySelector('[data-meta-kind="project"]')?.textContent).toContain("MiniCode");
      expect(card.querySelector('[data-meta-kind="repository"]')?.textContent).toContain("codex/wave10");
      expect(card.querySelector('[data-meta-kind="environment"]')?.textContent).toContain("MiniCode");
      expect(card.querySelector(".mc-task-hover-card-summary")?.textContent).toContain("Implemented Codex 26.1123 preview card");
      expect(card.querySelector(".mc-task-hover-card-unread")).toBeTruthy();

      // Leaving row and entering card within grace period keeps card open (flicker-proof)
      fireEvent.pointerLeave(row);
      act(() => { vi.advanceTimersByTime(80); });
      fireEvent.pointerEnter(card);
      act(() => { vi.advanceTimersByTime(200); });
      expect(screen.getByTestId("session-row-hover-card")).toBeTruthy();

      // Clicking full title inside card enters inline rename mode with IME protection
      fireEvent.click(card.querySelector<HTMLButtonElement>(".mc-task-hover-card-title-btn")!);
      const renameInput = card.querySelector<HTMLInputElement>('input[aria-label="聊天标题"]')!;
      expect(renameInput).toBeTruthy();
      fireEvent.change(renameInput, { target: { value: "Renamed from hover card" } });
      fireEvent.keyDown(renameInput, { key: "Enter", isComposing: true });
      expect(onInlineRename).not.toHaveBeenCalled();
      fireEvent.keyDown(renameInput, { key: "Enter" });
      expect(onInlineRename).toHaveBeenCalledExactlyOnceWith("hover-conv", "Renamed from hover card");

      // Escape dismisses card when not editing
      fireEvent.keyDown(document, { key: "Escape" });
      expect(screen.queryByTestId("session-row-hover-card")).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });
});
