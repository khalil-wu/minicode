/* @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { SidebarRenameDialog, showSidebarRenameDialog, type SidebarRenameDialogMessages } from "./SidebarRenameDialog";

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
const outside = (button = 0, ctrlKey = false) => fireEvent(document.querySelector(".mc-sidebar-rename-backdrop")!, new MouseEvent("pointerdown", { bubbles: true, button, ctrlKey }));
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

it("ignores composing Escape/nonprimary outside pointers and cycles focus inside the actual dialog", () => {
  const onClose = vi.fn();
  render(<SidebarRenameDialog {...options} onSave={vi.fn()} onClose={onClose} />);
  fireEvent.keyDown(textbox(), { key: "Escape", isComposing: true });
  fireEvent.keyDown(textbox(), { key: "Escape", keyCode: 229 });
  outside(2); outside(0, true);
  expect(onClose).not.toHaveBeenCalled();
  fireEvent.keyDown(textbox(), { key: "Tab", shiftKey: true });
  const close = screen.getByRole("button", { name: "关闭对话框" });
  expect(document.activeElement).toBe(close);
  fireEvent.keyDown(close, { key: "Tab" });
  expect(document.activeElement).toBe(textbox());
});
