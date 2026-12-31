/* @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { requestThreadTitle, SidebarRenameDialog, showSidebarRenameDialog, type SidebarRenameDialogMessages } from "./SidebarRenameDialog";

const messages: SidebarRenameDialogMessages = {
  title: { id: "sidebarElectron.customSections.editTitle" },
  subtitle: { id: "sidebarElectron.customSections.dialogSubtitle" },
  placeholder: { id: "sidebarElectron.customSections.namePlaceholder" },
  ariaLabel: { id: "sidebarElectron.customSections.nameAriaLabel" },
  submit: { id: "sidebarElectron.customSections.save" },
};
const options = { initialValue: "Original section", trimOnSave: true, requireNonEmpty: true, messages };
const textbox = () => screen.getByRole<HTMLInputElement>("textbox", { name: "分区名称" });
const save = () => fireEvent.submit(textbox().closest("form")!);
const backdrop = () => document.querySelector<HTMLElement>(".mc-sidebar-rename-backdrop")!;
const outside = (button = 0, ctrlKey = false) => {
  const overlay = backdrop();
  fireEvent.pointerDown(overlay, { button, ctrlKey });
  fireEvent.pointerUp(overlay, { button, ctrlKey });
  if (button === 0) fireEvent.click(overlay, { button, ctrlKey });
};
afterEach(() => {
  act(() => document.querySelector<HTMLButtonElement>(".mc-sidebar-rename-close")?.click());
  cleanup();
});

it("uses the source descriptors and focuses/selects the initial name through the actual dialog mount", async () => {
  const opener = document.createElement("button"); document.body.appendChild(opener); opener.focus();
  let finished!: Promise<void>;
  const onSave = vi.fn();
  act(() => { finished = showSidebarRenameDialog({ ...options, onSave }); });
  const dialog = screen.getByRole("dialog", { name: "重命名分区" });
  expect(dialog.getAttribute("aria-modal")).toBe("true");
  expect(screen.getByText("随心整理聊天和项目")).toBeTruthy();
  expect(textbox().placeholder).toBe("分区名称");
  expect(document.activeElement).toBe(textbox());
  expect([textbox().selectionStart, textbox().selectionEnd]).toEqual([0, options.initialValue.length]);
  fireEvent.click(screen.getByRole("button", { name: "关闭对话框" }));
  await finished;
  expect(document.activeElement).toBe(opener);
  expect(onSave).not.toHaveBeenCalled();
  opener.remove();
});

it("uses the source 16px close glyph inside the padded button", () => {
  render(<SidebarRenameDialog {...options} onSave={vi.fn()} onClose={vi.fn()} />);
  const close = screen.getByRole<HTMLButtonElement>("button", { name: "关闭对话框" });
  const icon = close.querySelector("svg");
  expect(icon?.getAttribute("width")).toBe("16");
  expect(icon?.getAttribute("height")).toBe("16");
});

it("disables blank edit and restores input selection for an invalid form submission", () => {
  const onSave = vi.fn(), onClose = vi.fn();
  render(<SidebarRenameDialog {...options} onSave={onSave} onClose={onClose} />);
  fireEvent.change(textbox(), { target: { value: "   " } });
  expect(textbox().getAttribute("aria-invalid")).toBe("true");
  expect(screen.getByRole<HTMLButtonElement>("button", { name: "保存" }).disabled).toBe(true);
  save();
  expect(onSave).not.toHaveBeenCalled();
  expect(document.activeElement).toBe(textbox());
  expect([textbox().selectionStart, textbox().selectionEnd]).toEqual([0, 3]);
  expect(onClose).not.toHaveBeenCalled();
});

it("allows empty create and sends a trimmed value exactly once", async () => {
  const onSave = vi.fn(async () => true), onClose = vi.fn();
  render(<SidebarRenameDialog {...options} initialValue="" requireNonEmpty={false} onSave={onSave} onClose={onClose} />);
  fireEvent.change(textbox(), { target: { value: "   " } });
  expect(textbox().hasAttribute("aria-invalid")).toBe(false);
  expect(screen.getByRole<HTMLButtonElement>("button", { name: "保存" }).disabled).toBe(false);
  save(); save();
  await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
  expect(onSave).toHaveBeenCalledExactlyOnceWith("");
});

it("keeps pending input readonly, guards dismissal and duplicate submission, then retains false and the name", async () => {
  let resolve!: (result: boolean) => void;
  const onSave = vi.fn(() => new Promise<boolean>(done => { resolve = done; })), onClose = vi.fn();
  render(<SidebarRenameDialog {...options} onSave={onSave} onClose={onClose} />);
  fireEvent.change(textbox(), { target: { value: "  Keep typed name  " } });
  save(); save();
  expect(onSave).toHaveBeenCalledExactlyOnceWith("Keep typed name");
  expect(textbox().readOnly).toBe(true);
  expect(screen.getByRole<HTMLButtonElement>("button", { name: "取消" }).disabled).toBe(true);
  expect(screen.getByRole<HTMLButtonElement>("button", { name: "保存" }).disabled).toBe(true);
  expect(screen.queryByRole("button", { name: "关闭对话框" })).toBeNull();
  expect(document.querySelector('[data-sidebar-rename-source-icon="uXmq"]')).toBeTruthy();
  fireEvent.keyDown(textbox(), { key: "Escape" }); outside();
  const dialog = screen.getByRole("dialog");
  dialog.focus();
  textbox().setSelectionRange(2, 2);
  fireEvent.keyDown(dialog, { key: "Tab" });
  expect(document.activeElement).toBe(textbox());
  expect([textbox().selectionStart, textbox().selectionEnd]).toEqual([0, textbox().value.length]);
  fireEvent.click(screen.getByRole("button", { name: "取消" }));
  expect(onClose).not.toHaveBeenCalled();
  await act(async () => { resolve(false); });
  expect(textbox().value).toBe("  Keep typed name  ");
  expect(textbox().readOnly).toBe(false);
  expect(screen.queryByRole("alert")).toBeNull();
  expect(screen.getByRole("button", { name: "关闭对话框" })).toBeTruthy();
  expect(onClose).not.toHaveBeenCalled();
});

it("renders the native inline failure and preserves typed value for successful retry", async () => {
  const onSave = vi.fn().mockRejectedValueOnce(new Error("Private fixture error")).mockResolvedValueOnce(true), onClose = vi.fn();
  render(<SidebarRenameDialog {...options} onSave={onSave} onClose={onClose} />);
  fireEvent.change(textbox(), { target: { value: "  Retained draft  " } }); save();
  expect((await screen.findByRole("alert")).textContent).toBe("无法保存更改。请重试");
  expect(textbox().value).toBe("  Retained draft  ");
  expect(screen.queryByText("Private fixture error")).toBeNull();
  expect(onClose).not.toHaveBeenCalled(); save();
  await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
  expect(onSave.mock.calls).toEqual([["Retained draft"], ["Retained draft"]]);
});

it.each(["取消", "关闭对话框", "Escape", "outside"])("dismisses via %s with no save and restores opener/scrolling", async action => {
  const opener = document.createElement("button"); document.body.appendChild(opener); opener.focus();
  document.body.style.overflow = "auto";
  const onSave = vi.fn(); let finished!: Promise<void>;
  act(() => { finished = showSidebarRenameDialog({ ...options, onSave }); });
  fireEvent.change(textbox(), { target: { value: "Unsubmitted name" } });
  if (action === "Escape") fireEvent.keyDown(textbox(), { key: "Escape" });
  else if (action === "outside") outside();
  else fireEvent.click(screen.getByRole("button", { name: action }));
  await finished;
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(onSave).not.toHaveBeenCalled();
  expect(document.activeElement).toBe(opener);
  expect(document.body.style.overflow).toBe("auto");
  opener.remove(); document.body.style.overflow = "";
});

it("ignores composing Escape and context clicks, then selects edited text when Tab wraps", () => {
  const onClose = vi.fn();
  render(<SidebarRenameDialog {...options} onSave={vi.fn()} onClose={onClose} />);
  fireEvent.keyDown(textbox(), { key: "Escape", isComposing: true });
  fireEvent.keyDown(textbox(), { key: "Escape", keyCode: 229 });
  outside(2); outside(0, true);
  expect(onClose).not.toHaveBeenCalled();
  fireEvent.change(textbox(), { target: { value: "Changed" } });
  textbox().setSelectionRange(7, 7);
  fireEvent.keyDown(textbox(), { key: "Tab", shiftKey: true });
  const close = screen.getByRole("button", { name: "关闭对话框" });
  expect(document.activeElement).toBe(close);
  fireEvent.keyDown(close, { key: "Tab" });
  expect(document.activeElement).toBe(textbox());
  expect([textbox().selectionStart, textbox().selectionEnd]).toEqual([0, 7]);
});

it("waits for an outside click and ignores canceled presses and drags across the dialog edge", () => {
  const onClose = vi.fn();
  render(<SidebarRenameDialog {...options} onSave={vi.fn()} onClose={onClose} />);
  const overlay = backdrop();
  fireEvent.pointerDown(overlay, { button: 0 });
  expect(onClose).not.toHaveBeenCalled();
  fireEvent.pointerCancel(overlay);
  fireEvent.click(overlay);
  fireEvent.pointerDown(textbox(), { button: 0 });
  fireEvent.pointerUp(overlay, { button: 0 });
  fireEvent.click(overlay);
  fireEvent.pointerDown(overlay, { button: 0 });
  fireEvent.pointerUp(textbox(), { button: 0 });
  fireEvent.click(overlay);
  expect(onClose).not.toHaveBeenCalled();
  outside();
  expect(onClose).toHaveBeenCalledTimes(1);
});

it("dismisses immediately on a middle-button outside press", () => {
  const onClose = vi.fn();
  render(<SidebarRenameDialog {...options} onSave={vi.fn()} onClose={onClose} />);
  fireEvent.pointerDown(backdrop(), { button: 1 });
  expect(onClose).toHaveBeenCalledTimes(1);
});

it("returns a stray outside focus to the last control and keeps Escape working", () => {
  const onClose = vi.fn();
  render(<><button type="button">Background</button><SidebarRenameDialog {...options} onSave={vi.fn()} onClose={onClose} /></>);
  const outsideButton = screen.getByRole("button", { name: "Background" });
  textbox().setSelectionRange(2, 2);
  outsideButton.focus();
  expect(document.activeElement).toBe(textbox());
  expect([textbox().selectionStart, textbox().selectionEnd]).toEqual([0, options.initialValue.length]);
  const cancel = screen.getByRole("button", { name: "取消" });
  cancel.focus();
  outsideButton.focus();
  expect(document.activeElement).toBe(cancel);
  fireEvent.keyDown(document.activeElement!, { key: "Escape" });
  expect(onClose).toHaveBeenCalledTimes(1);
});

it("measures the natural form height again after failure and disconnects on unmount", async () => {
  let resized!: () => void;
  const observe = vi.fn(), disconnect = vi.fn();
  vi.stubGlobal("ResizeObserver", class {
    constructor(callback: () => void) { resized = callback; }
    observe = observe;
    disconnect = disconnect;
  });
  try {
    const view = render(<SidebarRenameDialog {...options} onSave={vi.fn().mockRejectedValue(new Error())} onClose={vi.fn()} />);
    const form = textbox().closest("form")!;
    const dialog = screen.getByRole("dialog");
    dialog.style.borderWidth = "0px";
    const height = vi.spyOn(form, "offsetHeight", "get").mockReturnValue(185);
    expect(observe).toHaveBeenCalledWith(form);
    await waitFor(() => expect(dialog.dataset.dialogHeightReady).toBe("true"));
    expect(dialog.style.getPropertyValue("--dialog-content-height")).toBe("185px");
    save();
    await screen.findByRole("alert");
    height.mockReturnValue(212);
    resized();
    await waitFor(() => expect(dialog.style.getPropertyValue("--dialog-content-height")).toBe("212px"));
    view.unmount();
    expect(disconnect).toHaveBeenCalledOnce();
    expect(dialog.dataset.dialogHeightReady).toBeUndefined();
    expect(dialog.style.getPropertyValue("--dialog-content-height")).toBe("");
  } finally {
    vi.unstubAllGlobals();
  }
});

it("uses the compact chat dialog and distinguishes an empty submission from cancellation", async () => {
  for (const value of [null, "", " Title "]) {
    let result!: Promise<string | null>;
    act(() => { result = requestThreadTitle("Existing"); });
    const name = screen.getByRole<HTMLInputElement>("textbox", { name: "聊天标题" });
    expect(screen.getByRole("dialog", { name: "重命名聊天" }).textContent).toContain("保持简短且易于识别");
    expect(name.placeholder).toBe("添加标题…");
    expect([document.activeElement === name, name.selectionStart, name.selectionEnd]).toEqual([true, 0, 8]);
    if (value === null) fireEvent.click(screen.getByRole("button", { name: "取消" }));
    else {
      fireEvent.change(name, { target: { value } });
      fireEvent.click(screen.getByRole("button", { name: "保存" }));
    }
    expect(await result).toBe(value);
    expect(screen.queryByRole("dialog")).toBeNull();
  }
});
