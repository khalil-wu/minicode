/* @vitest-environment jsdom */

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ locale: "en-US" }));
vi.mock("../i18n", () => ({ useI18n: () => ({ locale: mocks.locale }) }));

import { EditorEncodingPicker } from "./EditorEncodingPicker";
import { hasActiveFocusTrap } from "../hooks/useFocusTrap";

function mountPicker({ currentEncoding = "utf8", readOnly = false } = {}) {
  const onPick = vi.fn();
  const onClose = vi.fn();
  const view = render(<EditorEncodingPicker currentEncoding={currentEncoding} readOnly={readOnly} onPick={onPick} onClose={onClose} />);
  return { ...view, onPick, onClose };
}

function selectedOption() {
  return screen.getAllByRole("option").find(option => option.getAttribute("aria-selected") === "true")!;
}

describe("native encoding quick pick", () => {
  beforeEach(() => {
    mocks.locale = "en-US";
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => { callback(0); return 0; });
    vi.stubGlobal("cancelAnimationFrame", vi.fn());
    Object.defineProperty(HTMLElement.prototype, "scrollIntoView", { configurable: true, value: vi.fn() });
  });
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    document.body.style.overflow = "";
  });

  it("opens native action choices before selecting a codec to save", () => {
    const { onPick, onClose } = mountPicker({ currentEncoding: "utf16be" });
    const input = screen.getByRole("combobox", { name: "Select Action" });
    expect(screen.getAllByRole("option").map(option => option.textContent)).toEqual(["Reopen with Encoding", "Save with Encoding"]);
    expect(selectedOption().textContent).toBe("Reopen with Encoding");
    fireEvent.keyDown(input, { key: "ArrowDown" });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onPick).not.toHaveBeenCalled();
    expect(screen.getAllByRole("option")).toHaveLength(49);
    expect(screen.getByRole("combobox", { name: "Select File Encoding to Save with" })).toBe(input);
    expect(selectedOption().textContent).toBe("UTF-16 BEutf16be");
    fireEvent.change(input, { target: { value: "utf8bom" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onPick).toHaveBeenCalledWith("save", "utf8bom");
    expect(onClose).not.toHaveBeenCalled();
  });

  it("reopens with 48 codecs and selects UTF8 for an existing BOM file", () => {
    const { onPick } = mountPicker({ currentEncoding: "utf8bom" });
    fireEvent.click(screen.getByRole("option", { name: "Reopen with Encoding" }));
    expect(screen.getAllByRole("option")).toHaveLength(48);
    expect(screen.queryByText("UTF-8 with BOM")).toBeNull();
    expect(selectedOption().textContent).toBe("UTF-8utf8");
    fireEvent.keyDown(screen.getByRole("combobox"), { key: "Enter" });
    expect(onPick).toHaveBeenCalledWith("reopen", "utf8");
  });

  it("read-only files go directly to reopening and offer no save action", () => {
    const { onPick } = mountPicker({ readOnly: true, currentEncoding: "gb18030" });
    const input = screen.getByRole("combobox", { name: "Select File Encoding to Reopen File" });
    expect(screen.queryByText("Save with Encoding")).toBeNull();
    expect(screen.getAllByRole("option")).toHaveLength(48);
    expect(selectedOption().textContent).toBe("Simplified Chinese (GB18030)gb18030");
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onPick).toHaveBeenCalledWith("reopen", "gb18030");
  });

  it("supports Home, End and bounded arrows with a valid active descendant", () => {
    mountPicker({ readOnly: true });
    const input = screen.getByRole("combobox");
    fireEvent.keyDown(input, { key: "End" });
    const last = screen.getAllByRole("option").at(-1)!;
    expect(selectedOption()).toBe(last);
    expect(input.getAttribute("aria-activedescendant")).toBe(last.id);
    expect(vi.mocked(last.scrollIntoView).mock.instances.at(-1)).toBe(last);
    fireEvent.keyDown(input, { key: "ArrowDown" });
    expect(selectedOption()).toBe(last);
    fireEvent.keyDown(input, { key: "ArrowUp" });
    expect(selectedOption()).toBe(screen.getAllByRole("option").at(-2));
    fireEvent.keyDown(input, { key: "Home" });
    fireEvent.keyDown(input, { key: "ArrowUp" });
    expect(selectedOption()).toBe(screen.getAllByRole("option")[0]);
  });

  it("ignores Enter and Escape from composition and processes ordinary Escape once", () => {
    const { onPick, onClose } = mountPicker({ readOnly: true });
    const input = screen.getByRole("combobox");
    for (const key of ["Enter", "Escape"]) {
      fireEvent.keyDown(input, { key, isComposing: true });
      fireEvent.keyDown(input, { key, keyCode: 229 });
    }
    fireEvent.keyDown(input, { key: "Process" });
    expect(onPick).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.keyDown(input, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onPick).not.toHaveBeenCalled();
  });

  it("matches native label/ID subsequences and makes empty results inert", () => {
    const { onPick } = mountPicker({ readOnly: true });
    const input = screen.getByRole("combobox");
    fireEvent.change(input, { target: { value: "u16b" } });
    expect(screen.getAllByRole("option").map(option => option.textContent)).toEqual(["UTF-16 BEutf16be"]);
    fireEvent.change(input, { target: { value: "no-such-codec" } });
    expect(screen.queryAllByRole("option")).toHaveLength(0);
    expect(screen.getByText("No matching results")).toBeTruthy();
    expect(input.getAttribute("aria-activedescendant")).toBeNull();
    fireEvent.keyDown(input, { key: "ArrowDown" });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onPick).not.toHaveBeenCalled();
    fireEvent.change(input, { target: { value: "  koI8-t  " } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onPick).toHaveBeenCalledWith("reopen", "koi8t");
  });

  it("resets the action query before showing codecs and searches English action detail in Chinese", () => {
    mocks.locale = "zh-CN";
    const { onPick } = mountPicker();
    const input = screen.getByRole("combobox", { name: "选择操作" });
    fireEvent.change(input, { target: { value: "save" } });
    expect(screen.getAllByRole("option")).toHaveLength(1);
    expect(screen.getByText("Save with Encoding")).toBeTruthy();
    fireEvent.keyDown(input, { key: "Enter" });
    expect((input as HTMLInputElement).value).toBe("");
    expect(screen.getAllByRole("option")).toHaveLength(49);
    expect(screen.getByRole("combobox", { name: "选择保存文件的编码" })).toBe(input);
    expect(onPick).not.toHaveBeenCalled();
  });

  it("uses the existing quick-pick layout, traps Tab and restores the trigger", () => {
    const trigger = document.createElement("button");
    trigger.textContent = "File encoding";
    document.body.appendChild(trigger);
    trigger.focus();
    const { unmount, onClose } = mountPicker();
    const dialog = screen.getByRole("dialog", { name: "Change File Encoding" });
    const input = screen.getByRole("combobox");
    expect(dialog.classList.contains("quick-open-surface")).toBe(true);
    expect(dialog.classList.contains("unified-search-dialog")).toBe(true);
    expect(dialog.parentElement?.getAttribute("data-code-quick-pick")).toBe("true");
    expect(document.activeElement).toBe(input);
    expect(hasActiveFocusTrap()).toBe(true);
    expect(document.body.style.overflow).toBe("hidden");
    expect(screen.getAllByRole("option").every(option => option.tabIndex === -1)).toBe(true);
    expect(fireEvent.keyDown(input, { key: "Tab" })).toBe(false);
    expect(document.activeElement).toBe(input);
    expect(fireEvent.keyDown(input, { key: "Tab", shiftKey: true })).toBe(false);
    fireEvent.mouseDown(dialog);
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.mouseDown(dialog.parentElement!);
    expect(onClose).toHaveBeenCalledTimes(1);
    unmount();
    expect(hasActiveFocusTrap()).toBe(false);
    expect(document.activeElement).toBe(trigger);
    expect(document.body.style.overflow).toBe("");
    trigger.remove();
  });
});
