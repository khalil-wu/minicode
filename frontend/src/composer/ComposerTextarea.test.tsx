/* @vitest-environment jsdom */

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ComposerTextarea } from "./ComposerTextarea";
import { MAX_EDITABLE_PASTE_CHARS } from "./pasted-text";
import { useAppStore } from "../stores";
import { useState } from "react";
import { readFileSync } from "node:fs";

afterEach(cleanup);

it("reports actual caret and IME selection and applies a requested caret without replacing the input", () => {
  const select = vi.fn();
  const change = vi.fn();
  const submit = vi.fn();
  const view = render(<ComposerTextarea value="prefix @file suffix" onChange={change} onSelectionChange={select} onSubmit={submit} />);
  const textarea = screen.getByRole("textbox") as HTMLTextAreaElement;
  textarea.setSelectionRange(12, 12);
  fireEvent.select(textarea);
  expect(select).toHaveBeenLastCalledWith("prefix @file suffix", { start: 12, end: 12, composing: false });
  fireEvent.compositionStart(textarea);
  expect(select).toHaveBeenLastCalledWith("prefix @file suffix", { start: 12, end: 12, composing: true });
  fireEvent.keyDown(textarea, { key: "Enter" });
  expect(submit).not.toHaveBeenCalled();
  fireEvent.compositionEnd(textarea);
  expect(select).toHaveBeenLastCalledWith("prefix @file suffix", { start: 12, end: 12, composing: false });
  view.rerender(<ComposerTextarea value="prefix  suffix" onChange={change} onSubmit={submit} selectionRequest={{ start: 7, end: 7 }} />);
  expect(screen.getByRole("textbox")).toBe(textarea);
  expect(textarea.selectionStart).toBe(7);
  expect(document.activeElement).toBe(textarea);
});

it("shows a readable skill name and declared icon while removing by the original identifier", () => {
  const remove = vi.fn();
  render(<ComposerTextarea value="review this" onChange={vi.fn()} onSubmit={vi.fn()}
    skillTokens={[{ name: "code-review", displayName: "Code Review", icon: "/api/skills/asset?skill_path=review&variant=small" }]}
    onRemoveSkill={remove} />);
  const label = screen.getByText("Code Review");
  expect(label.closest(".composer-skill-token")?.querySelector("img")?.getAttribute("src")).toContain("skill_path=review");
  fireEvent.click(label);
  expect(remove).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "移除技能 Code Review" }));
  expect(remove).toHaveBeenCalledWith("code-review");
  expect((screen.getByRole("textbox") as HTMLTextAreaElement).value).toBe("review this");
  expect(document.activeElement).toBe(screen.getByRole("textbox"));
});

it("keeps the textarea mounted and focused when Backspace removes the last selected skill", () => {
  function ComposerWithSkill() {
    const [skills, setSkills] = useState([{ name: "verify", displayName: "Verify" }]);
    return <ComposerTextarea value="" onChange={vi.fn()} onSubmit={vi.fn()}
      skillTokens={skills} onRemoveLastSkill={() => setSkills([])} />;
  }
  render(<ComposerWithSkill />);
  const textarea = screen.getByRole("textbox");
  textarea.focus();
  fireEvent.keyDown(textarea, { key: "Backspace" });
  expect(screen.queryByText("Verify")).toBeNull();
  expect(screen.getByRole("textbox")).toBe(textarea);
  expect(document.activeElement).toBe(textarea);
});

it("removes an inline skill with Backspace at the start without erasing the draft or intercepting forward Delete", () => {
  const remove = vi.fn();
  render(<ComposerTextarea value="review this change" onChange={vi.fn()} onSubmit={vi.fn()}
    skillTokens={[{ name: "code-review", displayName: "Code Review" }]} onRemoveLastSkill={remove} />);
  const textarea = screen.getByRole("textbox") as HTMLTextAreaElement;
  textarea.setSelectionRange(0, 6);
  fireEvent.keyDown(textarea, { key: "Backspace" });
  expect(remove).not.toHaveBeenCalled();
  textarea.setSelectionRange(0, 0);
  fireEvent.keyDown(textarea, { key: "Delete" });
  expect(remove).not.toHaveBeenCalled();
  fireEvent.keyDown(textarea, { key: "Backspace" });
  expect(remove).toHaveBeenCalledOnce();
  expect(textarea.value).toBe("review this change");
});

const renderTextarea = (overrides?: {
  value?: string;
  onDropFiles?: (files: File[]) => void;
  onChange?: (v: string) => void;
  onHistorySearch?: () => void;
  onSubmit?: () => void;
}) => {
  const onDropFiles = overrides?.onDropFiles ?? vi.fn();
  const onChange = overrides?.onChange ?? vi.fn();
  render(
    <ComposerTextarea
      value={overrides?.value ?? ""}
      onChange={onChange}
      onSubmit={overrides?.onSubmit ?? vi.fn()}
      onDropFiles={onDropFiles}
      onHistorySearch={overrides?.onHistorySearch}
    />,
  );
  return { onDropFiles, onChange, textarea: screen.getByRole("textbox") as HTMLTextAreaElement };
};

// Build a ClipboardEvent-like paste with the given text and optional files.
const firePaste = (textarea: HTMLTextAreaElement, opts: { text?: string; files?: File[] }) => {
  const items = (opts.files ?? []).map((file) => ({
    kind: "file" as const,
    getAsFile: () => file,
  }));
  const clipboardData = {
    items,
    getData: (type: string) => (type === "text" || type === "text/plain" ? opts.text ?? "" : ""),
    files: opts.files ?? [],
  };
  fireEvent.paste(textarea, { clipboardData });
};

describe("ComposerTextarea paste-to-attachment", () => {
  it("uses Enter to send by default and Shift+Enter for a newline", () => {
    const onSubmit = vi.fn();
    useAppStore.setState({ sendShortcut: "enter" });
    const { textarea } = renderTextarea({ onSubmit });

    fireEvent.keyDown(textarea, { key: "Enter" });
    fireEvent.keyDown(textarea, { key: "Enter", shiftKey: true });

    expect(onSubmit).toHaveBeenCalledTimes(1);
  });

  it("uses Ctrl/Cmd+Enter when the alternate send shortcut is selected", () => {
    const onSubmit = vi.fn();
    useAppStore.setState({ sendShortcut: "mod-enter" });
    const { textarea } = renderTextarea({ onSubmit });

    fireEvent.keyDown(textarea, { key: "Enter" });
    fireEvent.keyDown(textarea, { key: "Enter", ctrlKey: true });

    expect(onSubmit).toHaveBeenCalledTimes(1);
  });

  it.each(["single-line", "soft wrapped text ".repeat(80), "first\nsecond", "first\n"])("requires a modifier only when Source's multiline mode has an actual hard break: %s", value => {
    useAppStore.setState({ sendShortcut: "cmdIfMultiline" });
    const onSubmit = vi.fn();
    const { textarea } = renderTextarea({ value, onSubmit });
    const prevented = !fireEvent.keyDown(textarea, { key: "Enter" });
    expect(onSubmit).toHaveBeenCalledTimes(value.includes("\n") ? 0 : 1);
    expect(prevented).toBe(!value.includes("\n"));
    fireEvent.keyDown(textarea, { key: "Enter", shiftKey: true });
    fireEvent.keyDown(textarea, { key: "Enter", altKey: true });
    fireEvent.keyDown(textarea, { key: "Enter", ctrlKey: true, repeat: true });
    expect(onSubmit).toHaveBeenCalledTimes(value.includes("\n") ? 0 : 1);
    fireEvent.keyDown(textarea, { key: "Enter", ctrlKey: true });
    expect(onSubmit).toHaveBeenCalledTimes(value.includes("\n") ? 1 : 2);
  });

  it.each((["enter", "cmdIfMultiline", "mod-enter"] as const).flatMap(shortcut => [false, true].map(menuOpen => ({ shortcut, menuOpen }))))("uses Source's opposite follow-up chord for $shortcut only during a real running response (menu=$menuOpen)", ({ shortcut, menuOpen }) => {
    useAppStore.setState({ sendShortcut: shortcut });
    const normal = vi.fn(), alternate = vi.fn();
    const view = render(<ComposerTextarea value="follow up\nsecond line" onChange={vi.fn()} onSubmit={normal}
      onAlternateSubmit={alternate} isResponseInProgress menuOpen={menuOpen} />);
    const input = screen.getByRole("textbox");
    const chord = { key: "Enter", metaKey: true, shiftKey: shortcut !== "enter" };
    fireEvent.keyDown(input, { ...chord, isComposing: true });
    fireEvent.keyDown(input, { ...chord, altKey: true });
    expect(alternate).not.toHaveBeenCalled();
    expect(normal).not.toHaveBeenCalled();
    fireEvent.keyDown(input, chord);
    expect(alternate).toHaveBeenCalledExactlyOnceWith();
    expect(normal).not.toHaveBeenCalled();
    view.rerender(<ComposerTextarea value="follow up\nsecond line" onChange={vi.fn()} onSubmit={normal}
      onAlternateSubmit={alternate} isResponseInProgress={false} menuOpen={menuOpen} />);
    fireEvent.keyDown(input, { key: "Enter", ctrlKey: true });
    expect(normal).toHaveBeenCalledExactlyOnceWith();
    expect(alternate).toHaveBeenCalledOnce();
  });

  it("keeps a suggestion menu's bare keys separate from editor newline and submit chords", () => {
    useAppStore.setState({ sendShortcut: "enter" });
    const submit = vi.fn();
    render(<ComposerTextarea value="$review" onChange={vi.fn()} onSubmit={submit} menuOpen />);
    const input = screen.getByRole("textbox");
    for (const key of ["ArrowUp", "ArrowDown", "Enter", "Escape"]) {
      expect(fireEvent.keyDown(input, { key })).toBe(false);
    }
    for (const gesture of [{ key: "Tab" }, { key: "Enter", shiftKey: true }, { key: "Enter", altKey: true }, { key: "Tab", shiftKey: true }]) {
      expect(fireEvent.keyDown(input, gesture)).toBe(true);
    }
    for (const key of ["ArrowUp", "ArrowDown", "Enter", "Escape", "Tab"]) {
      expect(fireEvent.keyDown(input, { key, isComposing: true })).toBe(true);
      expect(fireEvent.keyDown(input, { key, keyCode: 229 })).toBe(true);
    }
    expect(submit).not.toHaveBeenCalled();
    expect(fireEvent.keyDown(input, { key: "Enter", ctrlKey: true })).toBe(false);
    expect(submit).toHaveBeenCalledOnce();
  });

  it("lets Enter submit past a suggestion menu that has no selectable results", () => {
    useAppStore.setState({ sendShortcut: "enter" });
    const submit = vi.fn();
    render(<ComposerTextarea value="/missing-command" onChange={vi.fn()} onSubmit={submit} menuOpen menuEmpty />);
    const input = screen.getByRole("textbox");
    fireEvent.keyDown(input, { key: "Enter" });
    expect(submit).toHaveBeenCalledOnce();
  });

  it("preserves one textarea and its font declarations from Latin placeholder to CJK input", () => {
    const onChange = vi.fn(), onSubmit = vi.fn();
    const composer = (value: string) => <ComposerTextarea value={value} onChange={onChange} onSubmit={onSubmit} placeholder="Ask MiniCode" />;
    const view = render(composer(""));
    const textarea = screen.getByRole("textbox") as HTMLTextAreaElement;
    const metrics = () => {
      const style = textarea.style;
      return { family: style.fontFamily, size: style.fontSize, weight: style.fontWeight,
        lineHeight: style.lineHeight, letterSpacing: style.letterSpacing };
    };

    expect(textarea.placeholder).toBe("Ask MiniCode");
    expect(textarea.value).toBe("");
    const placeholderMetrics = metrics();

    view.rerender(composer("你好 Hello"));
    expect(screen.getByRole("textbox")).toBe(textarea);
    expect(textarea.value).toBe("你好 Hello");
    expect(metrics()).toEqual(placeholderMetrics);
    expect(textarea.style.fontFamily).toBe("var(--font-prose)");
    expect(textarea.style.fontSize).toBe("var(--text-md)");
    expect(textarea.style.lineHeight).toBe("var(--leading-relaxed)");
    expect(textarea.style.fontWeight).toBe("");
    expect(textarea.style.letterSpacing).toBe("0px");
  });

  it("keeps the Code mode input aligned with the compact desktop composer", () => {
    const { textarea } = renderTextarea();

    expect(textarea.style.padding).toBe("0px");
    expect(textarea.parentElement?.className).toBe("composer-textarea-frame");
    expect(textarea.getAttribute("placeholder")).toBe("随心输入");
  });

  it("keeps vertical scrolling enabled when an editable draft exceeds the height cap", () => {
    const { textarea } = renderTextarea({ value: Array.from({ length: 80 }, (_, i) => `line ${i}`).join("\n") });

    expect(textarea.classList.contains("overflow-y-auto")).toBe(true);
    expect(textarea.classList.contains("overflow-y-hidden")).toBe(false);
  });

  it("inserts a short text paste normally (no diversion)", () => {
    const { onDropFiles, textarea } = renderTextarea();
    firePaste(textarea, { text: "a short note" });
    // Short paste must NOT be converted to an attachment.
    expect(onDropFiles).not.toHaveBeenCalled();
  });

  it("keeps substantial long-form text editable below the limit", () => {
    const { onDropFiles, textarea } = renderTextarea();
    const bigText = "x".repeat(2500);
    firePaste(textarea, { text: bigText });

    expect(onDropFiles).not.toHaveBeenCalled();
  });

  it("keeps many-line text editable when it is below the character limit", () => {
    const { onDropFiles, textarea } = renderTextarea();
    const manyLines = Array.from({ length: 30 }, (_, i) => `line ${i}`).join("\n");
    firePaste(textarea, { text: manyLines });

    expect(onDropFiles).not.toHaveBeenCalled();
  });

  it("diverts only text that would exceed the editable draft limit", async () => {
    const { onDropFiles, textarea } = renderTextarea();
    const bigText = "长".repeat(MAX_EDITABLE_PASTE_CHARS + 1);
    firePaste(textarea, { text: bigText });

    expect(onDropFiles).toHaveBeenCalledTimes(1);
    const files = onDropFiles.mock.calls[0][0] as File[];
    expect(files).toHaveLength(1);
    expect(files[0].name).toMatch(/^pasted-\d+\.txt$/);
    expect(files[0].type).toBe("text/plain");
    const content = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onerror = () => reject(reader.error);
      reader.onload = () => resolve(String(reader.result ?? ""));
      reader.readAsText(files[0]);
    });
    expect(content).toBe(bigText);
  });

  it("uses the selected range when deciding whether the resulting draft fits", () => {
    const existing = "x".repeat(MAX_EDITABLE_PASTE_CHARS);
    const { onDropFiles, textarea } = renderTextarea({ value: existing });
    textarea.setSelectionRange(0, 100);

    firePaste(textarea, { text: "replacement" });

    expect(onDropFiles).not.toHaveBeenCalled();
  });

  it("prioritizes file-clipboard items over the text branch", () => {
    const { onDropFiles, textarea } = renderTextarea();
    const img = new File(["binary"], "screenshot.png", { type: "image/png" });
    // Even with a large accompanying text payload, a real file wins.
    firePaste(textarea, { text: "x".repeat(5000), files: [img] });

    expect(onDropFiles).toHaveBeenCalledTimes(1);
    const files = onDropFiles.mock.calls[0][0] as File[];
    expect(files).toHaveLength(1);
    expect(files[0].name).toBe("screenshot.png");
  });

  it("opens workspace prompt history with Ctrl+R without submitting", () => {
    const onHistorySearch = vi.fn();
    const { textarea } = renderTextarea({ onHistorySearch });
    fireEvent.keyDown(textarea, { key: "r", ctrlKey: true });
    expect(onHistorySearch).toHaveBeenCalledTimes(1);
  });
});
