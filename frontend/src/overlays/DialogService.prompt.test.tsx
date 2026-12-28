// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { showPrompt } from "./DialogService";

afterEach(cleanup);

it("distinguishes an empty Rename submission from Cancel when the source dialog permits empty input", async () => {
  let result!: Promise<string | null>;
  await act(async () => { result = showPrompt({ title: "Rename chat", message: "Name", defaultValue: "Old name", confirmLabel: "Save", allowEmpty: true }); });
  expect(screen.getByRole("dialog", { name: "Rename chat" }).getAttribute("data-wide")).toBe("true");
  expect(screen.getByRole("button", { name: "取消" }).getAttribute("data-variant")).toBe("ghost");
  const save = screen.getByRole("button", { name: "Save" });
  expect(save.getAttribute("data-variant")).toBe("primary");
  fireEvent.change(screen.getByRole("textbox"), { target: { value: "" } });
  fireEvent.click(save);
  expect(await result).toBe("");
});

it("keeps the existing empty-value behavior for unrelated prompts", async () => {
  let result!: Promise<string | null>;
  await act(async () => { result = showPrompt({ title: "Name", message: "Name", confirmLabel: "Save" }); });
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  expect(await result).toBeNull();
});

it("ignores IME composition Escape and Enter without closing, resolves after composition ends, and restores trigger focus", async () => {
  const opener = document.createElement("button");
  opener.textContent = "Rename trigger";
  document.body.appendChild(opener);
  opener.focus();

  const onConsumerResult = vi.fn();
  const underlyingEscape = vi.fn();
  render(<div onKeyDown={event => { if (event.key === "Escape") underlyingEscape(); }} />);

  let pendingResult!: Promise<string | null>;
  try {
    await act(async () => {
      pendingResult = showPrompt({ title: "重命名", message: "新名称", defaultValue: "初始" });
      void pendingResult.then(onConsumerResult);
    });
    const input = screen.getByRole("textbox", { name: "新名称" }) as HTMLInputElement;
    fireEvent.change(input, { target: { value: "未完成的中文重命名" } });

    for (const flags of [{ isComposing: true }, { keyCode: 229 }, { key: "Process", keyCode: 229 }]) {
      fireEvent.keyDown(input, { key: "Escape", ...flags });
      fireEvent.keyDown(input, { key: "Enter", ...flags });
      await act(async () => {});
      expect(screen.getByRole("dialog", { name: "重命名" })).toBeTruthy();
      expect(input.value).toBe("未完成的中文重命名");
      expect(onConsumerResult).not.toHaveBeenCalled();
      expect(underlyingEscape).not.toHaveBeenCalled();
    }

    fireEvent.keyDown(input, { key: "Enter" });
    expect(await pendingResult).toBe("未完成的中文重命名");
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(opener);

    // Verify ordinary Escape returns null and restores focus cleanly.
    let cancelResult!: Promise<string | null>;
    await act(async () => {
      cancelResult = showPrompt({ title: "重命名", message: "新名称" });
    });
    const cancelInput = screen.getByRole("textbox", { name: "新名称" }) as HTMLInputElement;
    fireEvent.keyDown(cancelInput, { key: "Escape" });
    expect(await cancelResult).toBeNull();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(underlyingEscape).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(opener);
  } finally {
    opener.remove();
  }
});
