/* @vitest-environment jsdom */

import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { createPortal } from "react-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FocusTrapParentContext, hasOtherActiveFocusTrap, useFocusTrap } from "../../hooks/useFocusTrap";
import { ImageCommentLayer } from "./ImageCommentLayer";

afterEach(() => {
  cleanup();
});

describe("ImageCommentLayer non-modal popover Escape and focus restoration", () => {
  it("restores focus to the pin button when closing the edit popover via Escape, Cancel, or Save, and to surface when deleting", async () => {
    const onAdd = vi.fn();
    const onUpdate = vi.fn();
    const onDelete = vi.fn();
    const parentSpy = vi.fn();

    render(
      <div onKeyDown={parentSpy}>
        <ImageCommentLayer
          active
          comments={[{ id: "c1", x: 0.4, y: 0.4, text: "First note" }]}
          onAddComment={onAdd}
          onUpdateComment={onUpdate}
          onDeleteComment={onDelete}
        />
      </div>,
    );

    const pin = screen.getByRole("button", { name: "评论 1: First note" });
    const surface = screen.getByRole("button", { name: "图片评论画布" });

    // Open edit popover -> focus input -> Escape guards IME/defaultPrevented -> closes and restores pin focus
    fireEvent.click(pin);
    const editDialog = screen.getByRole("dialog", { name: "编辑评论" });
    const input = screen.getByPlaceholderText("添加评论…") as HTMLInputElement;
    await waitFor(() => expect(document.activeElement).toBe(input));

    // IME composing Escape does not close or bubble
    const imeEsc = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    Object.defineProperty(imeEsc, "isComposing", { value: true });
    act(() => { input.dispatchEvent(imeEsc); });
    expect(screen.getByRole("dialog", { name: "编辑评论" })).toBeTruthy();
    expect(parentSpy).not.toHaveBeenCalled();

    // defaultPrevented Escape does not close
    const prevented = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    prevented.preventDefault();
    act(() => { input.dispatchEvent(prevented); });
    expect(screen.getByRole("dialog", { name: "编辑评论" })).toBeTruthy();

    // Escape from a button inside popover (not just input) closes and restores focus to pin
    const cancelBtn = screen.getByRole("button", { name: "取消" });
    cancelBtn.focus();
    const escFromBtn = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    act(() => { cancelBtn.dispatchEvent(escFromBtn); });
    expect(escFromBtn.defaultPrevented).toBe(true);
    expect(parentSpy).not.toHaveBeenCalled();
    expect(screen.queryByRole("dialog", { name: "编辑评论" })).toBeNull();
    await waitFor(() => expect(document.activeElement).toBe(pin));
    expect(editDialog.isConnected).toBe(false);

    // Delete restores focus to surface button
    fireEvent.click(pin);
    fireEvent.click(screen.getByRole("button", { name: "删除评论" }));
    expect(onDelete).toHaveBeenCalledWith("c1");
    await waitFor(() => expect(document.activeElement).toBe(surface));
  });

  it("restores focus to the surface button when closing the draft comment popover via Escape", async () => {
    const parentSpy = vi.fn();
    render(
      <div onKeyDown={parentSpy}>
        <ImageCommentLayer
          active
          comments={[]}
          onAddComment={vi.fn()}
          onUpdateComment={vi.fn()}
          onDeleteComment={vi.fn()}
        />
      </div>,
    );
    const surface = screen.getByRole("button", { name: "图片评论画布" });
    surface.focus();
    fireEvent.click(surface, { detail: 0, clientX: 0, clientY: 0 });
    expect(screen.getByRole("dialog", { name: "添加评论" })).toBeTruthy();
    const input = screen.getByPlaceholderText("添加评论…");
    await waitFor(() => expect(document.activeElement).toBe(input));

    fireEvent.keyDown(input, { key: "Escape" });
    expect(parentSpy).not.toHaveBeenCalled();
    expect(screen.queryByRole("dialog", { name: "添加评论" })).toBeNull();
    await waitFor(() => expect(document.activeElement).toBe(surface));
  });

  it("restores focus inside an enclosing FocusTrapParentContext trap, while yielding to nested child or external traps", async () => {
    function NestedTrap({ label }: { label: string }) {
      const ref = useFocusTrap(true);
      return createPortal(
        <div ref={ref} role="dialog" aria-modal="true" aria-label={label} tabIndex={-1}>
          <button type="button">{label} Action</button>
        </div>,
        document.body,
      );
    }

    function OverlayHost({ showDiscard, showExternal }: { showDiscard: boolean; showExternal: boolean }) {
      const overlayRef = useFocusTrap(true);
      return (
        <>
          <div ref={overlayRef} role="dialog" aria-modal="true" aria-label="Overlay" tabIndex={-1}>
            <FocusTrapParentContext.Provider value={overlayRef}>
              <ImageCommentLayer
                active
                comments={[{ id: "c1", x: 0.4, y: 0.4, text: "Pin inside overlay" }]}
                onAddComment={vi.fn()}
                onUpdateComment={vi.fn()}
                onDeleteComment={vi.fn()}
              />
              {showDiscard && <NestedTrap label="Discard" />}
            </FocusTrapParentContext.Provider>
          </div>
          {showExternal && <NestedTrap label="External" />}
        </>
      );
    }

    // 1. Inside enclosing ImagePreviewOverlay-style trap only: focus restores cleanly to pin and surface.
    const view = render(<OverlayHost showDiscard={false} showExternal={false} />);
    const overlay = screen.getByRole("dialog", { name: "Overlay" });
    expect(hasOtherActiveFocusTrap(overlay)).toBe(false);

    const pin = screen.getByRole("button", { name: "评论 1: Pin inside overlay" });
    const surface = screen.getByRole("button", { name: "图片评论画布" });

    fireEvent.click(pin);
    const input = screen.getByPlaceholderText("添加评论…") as HTMLInputElement;
    await waitFor(() => expect(document.activeElement).toBe(input));
    fireEvent.keyDown(input, { key: "Escape" });
    await waitFor(() => expect(document.activeElement).toBe(pin));

    surface.focus();
    fireEvent.click(surface, { detail: 0, clientX: 0, clientY: 0 });
    const draftInput = screen.getByPlaceholderText("添加评论…") as HTMLInputElement;
    await waitFor(() => expect(document.activeElement).toBe(draftInput));
    fireEvent.keyDown(draftInput, { key: "Escape" });
    await waitFor(() => expect(document.activeElement).toBe(surface));

    // 2. When a nested discard dialog trap opens before the microtask runs: do not steal focus.
    fireEvent.click(pin);
    const editInput = screen.getByPlaceholderText("添加评论…") as HTMLInputElement;
    await waitFor(() => expect(document.activeElement).toBe(editInput));
    fireEvent.keyDown(editInput, { key: "Escape" });
    view.rerender(<OverlayHost showDiscard showExternal={false} />);
    const discardBtn = screen.getByRole("button", { name: "Discard Action" });
    discardBtn.focus();
    expect(hasOtherActiveFocusTrap(overlay)).toBe(true);
    await act(async () => { await Promise.resolve(); });
    expect(document.activeElement).toBe(discardBtn);

    // 3. When an unrelated external modal trap opens before the microtask runs: do not steal focus.
    view.rerender(<OverlayHost showDiscard={false} showExternal={false} />);
    fireEvent.click(pin);
    const editInput2 = screen.getByPlaceholderText("添加评论…") as HTMLInputElement;
    await waitFor(() => expect(document.activeElement).toBe(editInput2));
    fireEvent.keyDown(editInput2, { key: "Escape" });
    view.rerender(<OverlayHost showDiscard={false} showExternal />);
    const externalBtn = screen.getByRole("button", { name: "External Action" });
    externalBtn.focus();
    expect(hasOtherActiveFocusTrap(overlay)).toBe(true);
    await act(async () => { await Promise.resolve(); });
    expect(document.activeElement).toBe(externalBtn);
  });

  it("suppresses focus restoration when standalone ImageCommentLayer sees an active external focus trap", async () => {
    function ExternalModal() {
      const ref = useFocusTrap(true);
      return createPortal(
        <div ref={ref} role="dialog" aria-modal="true" aria-label="Standalone External" tabIndex={-1}>
          <button type="button">Standalone External Action</button>
        </div>,
        document.body,
      );
    }

    const view = render(
      <>
        <ImageCommentLayer
          active
          comments={[{ id: "c1", x: 0.4, y: 0.4, text: "Standalone pin" }]}
          onAddComment={vi.fn()}
          onUpdateComment={vi.fn()}
          onDeleteComment={vi.fn()}
        />
      </>,
    );
    const pin = screen.getByRole("button", { name: "评论 1: Standalone pin" });
    fireEvent.click(pin);
    const input = screen.getByPlaceholderText("添加评论…") as HTMLInputElement;
    await waitFor(() => expect(document.activeElement).toBe(input));
    fireEvent.keyDown(input, { key: "Escape" });
    view.rerender(
      <>
        <ImageCommentLayer
          active
          comments={[{ id: "c1", x: 0.4, y: 0.4, text: "Standalone pin" }]}
          onAddComment={vi.fn()}
          onUpdateComment={vi.fn()}
          onDeleteComment={vi.fn()}
        />
        <ExternalModal />
      </>,
    );
    const externalBtn = screen.getByRole("button", { name: "Standalone External Action" });
    externalBtn.focus();
    await act(async () => { await Promise.resolve(); });
    expect(document.activeElement).toBe(externalBtn);
  });
});
