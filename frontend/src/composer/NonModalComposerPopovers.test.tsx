/* @vitest-environment jsdom */

import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useAppStore } from "../stores";
import { ThreadReferencePicker } from "./ThreadReferencePicker";

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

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

});
