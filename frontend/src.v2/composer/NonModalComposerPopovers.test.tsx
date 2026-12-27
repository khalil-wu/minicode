/* @vitest-environment jsdom */

import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useFocusTrap } from "../hooks/useFocusTrap";
import { useAppStore } from "../stores";
import { ThreadReferencePicker } from "./ThreadReferencePicker";
import { WorktreeEnvPopover } from "./ComposerExtendedModals";

vi.mock("../protocol/workspace", async (importOriginal) => ({
  ...await importOriginal<typeof import("../protocol/workspace")>(),
  listWorkspaceTree: vi.fn(async () => ({ children: [] })),
}));
vi.mock("../protocol/api", async (importOriginal) => ({
  ...await importOriginal<typeof import("../protocol/api")>(),
  fetchWithTimeout: vi.fn(async () => ({ ok: true, json: async () => ({ branches: ["main"] }) })),
}));

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

function ActiveTrapHarness() {
  const ref = useFocusTrap(true);
  return (
    <div ref={ref} tabIndex={-1} role="dialog" aria-modal="true" aria-label="Mock modal">
      <button type="button">Modal button</button>
    </div>
  );
}

describe("Composer non-modal popovers Escape layering and focus restoration", () => {
  it("ThreadReferencePicker guards IME/defaultPrevented Escape and restores focus to trigger", async () => {
    useAppStore.setState({
      conversations: [{ id: "c-other", title: "Other chat", updatedAt: "", workspaceRoot: "/repo" }],
    });
    const onClose = vi.fn();
    const onBubbled = vi.fn();
    function Harness() {
      const [open, setOpen] = useState(false);
      return (
        <div onKeyDown={(e) => { if (e.key === "Escape") onBubbled(); }}>
          <button type="button" onClick={() => setOpen(true)}>Open thread picker</button>
          <ThreadReferencePicker
            open={open}
            ownerKey="owner-1"
            currentConversationId="c-curr"
            onClose={() => { setOpen(false); onClose(); }}
          />
        </div>
      );
    }
    render(<Harness />);
    const trigger = screen.getByRole("button", { name: "Open thread picker" });
    trigger.focus();
    fireEvent.click(trigger);
    const dialog = screen.getByTestId("thread-reference-picker");
    const search = screen.getByRole("searchbox", { name: "搜索对话" });
    await waitFor(() => expect(document.activeElement).toBe(search));

    // IME composing Escape does not close or bubble
    const imeEsc = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    Object.defineProperty(imeEsc, "isComposing", { value: true });
    act(() => { search.dispatchEvent(imeEsc); });
    expect(dialog.isConnected).toBe(true);
    expect(onClose).not.toHaveBeenCalled();
    expect(onBubbled).not.toHaveBeenCalled();

    // defaultPrevented Escape does not close
    const prevented = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    prevented.preventDefault();
    act(() => { search.dispatchEvent(prevented); });
    expect(dialog.isConnected).toBe(true);
    expect(onClose).not.toHaveBeenCalled();

    // Normal Escape closes, prevents default, stops propagation, and restores trigger focus
    onBubbled.mockClear();
    const esc = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    act(() => { search.dispatchEvent(esc); });
    expect(esc.defaultPrevented).toBe(true);
    expect(onBubbled).not.toHaveBeenCalled();
    expect(onClose).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(document.activeElement).toBe(trigger));

    // Close button also restores focus to trigger
    fireEvent.click(trigger);
    const closeBtn = screen.getByRole("button", { name: "关闭对话选择器" });
    closeBtn.focus();
    fireEvent.click(closeBtn);
    await waitFor(() => expect(document.activeElement).toBe(trigger));
  });

  it("WorktreeEnvPopover scopes Escape against external focus and modal traps, and restores trigger focus", async () => {
    const onClose = vi.fn();
    function Harness({ showTrap = false }: { showTrap?: boolean }) {
      const [open, setOpen] = useState(false);
      return (
        <div>
          <input aria-label="External input" />
          <button type="button" onClick={() => setOpen(true)}>Open worktree env</button>
          {open && (
            <WorktreeEnvPopover
              workspaceRoot="/repo"
              currentBranch="main"
              isMultiRoot={false}
              onClose={() => { setOpen(false); onClose(); }}
            />
          )}
          {showTrap && <ActiveTrapHarness />}
        </div>
      );
    }
    const view = render(<Harness />);
    const trigger = screen.getByRole("button", { name: "Open worktree env" });
    const ext = screen.getByLabelText("External input");
    trigger.focus();
    fireEvent.click(trigger);
    const popover = screen.getByTestId("composer-worktree-env-popover");
    const closeBtn = screen.getByRole("button", { name: "关闭" });

    // External focused input Escape must NOT close popover
    ext.focus();
    fireEvent.keyDown(ext, { key: "Escape" });
    expect(onClose).not.toHaveBeenCalled();

    // IME composing Escape inside popover must NOT close popover
    closeBtn.focus();
    fireEvent.keyDown(closeBtn, { key: "Escape", isComposing: true });
    expect(onClose).not.toHaveBeenCalled();

    // Active modal trap suppresses Escape
    view.rerender(<Harness showTrap />);
    fireEvent.keyDown(closeBtn, { key: "Escape" });
    expect(onClose).not.toHaveBeenCalled();

    // Without modal trap, Escape inside popover closes and restores focus to trigger
    view.rerender(<Harness showTrap={false} />);
    closeBtn.focus();
    const esc = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    act(() => { popover.dispatchEvent(esc); });
    expect(esc.defaultPrevented).toBe(true);
    expect(onClose).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(document.activeElement).toBe(trigger));
  });
});
