/* @vitest-environment jsdom */

import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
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
});
