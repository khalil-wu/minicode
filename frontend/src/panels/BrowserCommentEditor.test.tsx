/* @vitest-environment jsdom */

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BrowserCommentOverlaySession, BrowserDesignEdits, BrowserSavedComment } from "../desktop/runtime";
import { BrowserCommentEditor } from "./BrowserCommentEditor";

vi.mock("../i18n", () => ({ useI18n: () => ({ formatMessage: ({ id }: { id: string }) => id }) }));
const anchor = { id: "target", selector: "#target" };
const session: BrowserCommentOverlaySession = {
  sessionId: "active", text: "", url: "https://example.test/", primaryAnchor: anchor,
  additionalAnchors: [], createdAt: 0, updatedAt: 0,
};
const edits = (value: string): BrowserDesignEdits => ({
  declarations: [{ property: "width", previousValue: "145px", value }],
});
const saved: BrowserSavedComment = {
  ...session, id: "saved", text: "Full formatted message", anchors: [anchor],
  designChange: { ...edits("202px"), comment: "Original", selector: anchor.selector, elementTagName: "button" },
};
const cancel = vi.fn();
const props = {
  inline: true, stage: { current: null }, session, busy: false, value: "", canSend: true, onCancel: cancel,
  onChange: vi.fn(), onSubmit: vi.fn(), onDelete: vi.fn(), onHover: vi.fn(), onRemove: vi.fn(),
};
function escape(overrides = {}) {
  fireEvent.keyDown(screen.getByRole("textbox"), { key: "Escape", ...overrides });
}

describe("browser comment light dismissal", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => { callback(0); return 1; });
    vi.stubGlobal("cancelAnimationFrame", vi.fn());
  });
  afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

  it("retains edited text, ignores repeats and composition, and disarms on a new edit", () => {
    const view = render(<BrowserCommentEditor {...props} value="First" />);
    escape({ isComposing: true });
    escape({ keyCode: 229 });
    expect(screen.getByRole("dialog").style.animation).toBe("");
    escape();
    expect(screen.getByRole("dialog").style.animation).toContain("900ms");
    expect(document.activeElement).toBe(screen.getByRole("textbox"));
    escape({ repeat: true });
    view.rerender(<BrowserCommentEditor {...props} value="Updated" />);
    escape();
    expect(cancel).not.toHaveBeenCalled();
    escape();
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(props.onSubmit).not.toHaveBeenCalled();
  });

  it("requires the press to begin on the background and keeps a pending CSS draft", () => {
    render(<BrowserCommentEditor {...props} blocked />);
    const outside = screen.getByRole("presentation");
    fireEvent.mouseUp(outside);
    fireEvent.pointerDown(outside);
    fireEvent.pointerCancel(outside);
    fireEvent.mouseUp(outside);
    fireEvent.pointerDown(outside);
    fireEvent.mouseDown(outside);
    fireEvent.mouseUp(outside);
    expect(cancel).not.toHaveBeenCalled();
    escape();
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  it("compares a saved edit to the original note and normalized design changes", () => {
    const editing = { ...props, saved, value: "Original ", session: { ...session, editCommentId: saved.id } };
    const view = render(<BrowserCommentEditor {...editing} edits={edits("202px")} />);
    escape();
    expect(cancel).toHaveBeenCalledTimes(1);
    view.rerender(<BrowserCommentEditor {...editing} edits={edits("203px")} />);
    escape();
    expect(cancel).toHaveBeenCalledTimes(1);
    view.rerender(<BrowserCommentEditor {...editing} />);
    escape();
    expect(cancel).toHaveBeenCalledTimes(1);
    escape();
    expect(cancel).toHaveBeenCalledTimes(2);
  });

  it("keeps explicit cancel, a blank draft and the advanced editor single-step", () => {
    const view = render(<BrowserCommentEditor {...props} value=" " />);
    escape();
    expect(cancel).toHaveBeenCalledTimes(1);
    view.rerender(<BrowserCommentEditor {...props} inline={false} value="Advanced" />);
    expect(screen.queryByRole("presentation")).toBeNull();
    escape();
    expect(cancel).toHaveBeenCalledTimes(2);
    view.rerender(<BrowserCommentEditor {...props} session={{ ...session, editCommentId: saved.id }} saved={saved} value="Dirty" />);
    const button = screen.getAllByRole("button").find(item => item.textContent?.toLowerCase().includes("cancel"));
    expect(button).toBeTruthy();
    fireEvent.click(button!);
    expect(cancel).toHaveBeenCalledTimes(3);
  });
});
