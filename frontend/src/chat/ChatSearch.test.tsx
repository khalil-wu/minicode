// @vitest-environment jsdom
import { createRef } from "react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ChatSearch } from "./ChatSearch";

afterEach(() => {
  cleanup();
});

describe("ChatSearch IME and Escape propagation", () => {
  it("guards Escape and Enter against IME composition and defaultPrevented, and stops propagation on composing Escape", () => {
    const onClose = vi.fn();
    const parentKeyDown = vi.fn();
    const containerRef = createRef<HTMLDivElement>();

    render(
      <div onKeyDown={parentKeyDown}>
        <ChatSearch containerRef={containerRef} onClose={onClose} enableTargetScopes={false} />
        <div ref={containerRef}>hello world</div>
      </div>,
    );

    const input = screen.getByRole("textbox", { name: "搜索对话内容" });

    // Composing Escape via isComposing and keyCode 229 must not close or bubble
    fireEvent.keyDown(input, { key: "Escape", isComposing: true });
    fireEvent.keyDown(input, { key: "Escape", keyCode: 229 });
    expect(onClose).not.toHaveBeenCalled();
    expect(parentKeyDown).not.toHaveBeenCalled();

    // IME Process key must not close ChatSearch
    fireEvent.keyDown(input, { key: "Process" });
    expect(onClose).not.toHaveBeenCalled();

    // Composition session via compositionstart/compositionend also guards and stops composing Escape
    parentKeyDown.mockClear();
    fireEvent.compositionStart(input);
    fireEvent.keyDown(input, { key: "Escape" });
    expect(onClose).not.toHaveBeenCalled();
    expect(parentKeyDown).not.toHaveBeenCalled();
    fireEvent.compositionEnd(input);

    // defaultPrevented Escape must not close ChatSearch
    const preventedEscape = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    preventedEscape.preventDefault();
    input.dispatchEvent(preventedEscape);
    expect(onClose).not.toHaveBeenCalled();

    // defaultPrevented Enter must not trigger search navigation side effects
    const preventedEnter = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });
    preventedEnter.preventDefault();
    input.dispatchEvent(preventedEnter);
    expect(onClose).not.toHaveBeenCalled();

    // Normal Escape closes ChatSearch and stops propagation
    parentKeyDown.mockClear();
    fireEvent.keyDown(input, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(parentKeyDown).not.toHaveBeenCalled();
  });
});
