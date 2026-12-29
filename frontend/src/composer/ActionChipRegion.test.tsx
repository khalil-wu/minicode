/* @vitest-environment jsdom */

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.hoisted(() => {
  Object.defineProperty(globalThis, "matchMedia", {
    configurable: true,
    value: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }),
  });
});

import { useAppStore } from "../stores";
import { ContextChipRegion } from "./ActionChipRegion";
import * as contextActions from "../chat/context-reference-actions";

describe("ContextChipRegion", () => {
  afterEach(() => { cleanup(); vi.restoreAllMocks(); });

  it("leaves file, folder and plugin references in the rich input without rendering duplicate prefix actions", () => {
    const references = [
      { name: "app.tsx", path: "src/app.tsx", kind: "file" as const },
      { name: "src", path: "src", kind: "folder" as const },
      { name: "Notes", path: "plugin://notes@personal", configName: "notes@personal", kind: "plugin" as const },
    ];
    useAppStore.setState({
      actionChip: null,
      mentionResults: [],
      selectedMentions: references,
    });

    const { container } = render(<ContextChipRegion />);
    expect(container.childNodes).toHaveLength(0);
    expect(screen.queryByRole("button", { name: "打开 app.tsx" })).toBeNull();
    expect(screen.queryByRole("button", { name: "清空上下文引用" })).toBeNull();
    expect(useAppStore.getState().selectedMentions).toEqual(references);
  });

  it("keeps real browser annotations individually openable and removable without @ prefix or clearing inline references", () => {
    const inline = [
      { name: "app.tsx", path: "src/app.tsx", kind: "file" }, { name: "Notes", path: "plugin://notes@personal", configName: "notes@personal", kind: "plugin" },
    ] as const;
    const first = { kind: "browser_annotation" as const, name: "页面 A", path: "annotation://a", url: "https://example.test/a", note: "真实批注 A" };
    const second = { kind: "browser_annotation" as const, name: "页面 B", path: "annotation://b", url: "https://example.test/b", note: "真实批注 B" };
    const open = vi.spyOn(contextActions, "openContextReference").mockImplementation(() => {});
    useAppStore.setState({ actionChip: null, mentionResults: [], selectedMentions: [...inline, first, second] });
    const { container } = render(<ContextChipRegion />);
    expect(screen.queryByRole("button", { name: "清空上下文引用" })).toBeNull();
    expect(screen.queryByRole("button", { name: "从上下文中移除 app.tsx" })).toBeNull();
    expect(screen.queryByText(/^@/)).toBeNull();

    const pills = container.querySelectorAll('[data-annotation-attachment="true"]');
    expect(pills).toHaveLength(2);
    expect(pills[0]?.textContent).toBe("真实批注 A");
    expect(pills[1]?.textContent).toBe("真实批注 B");
    expect(container.querySelector("[data-composer-attachments][data-visible-attachments]")).not.toBeNull();

    fireEvent.click(pills[0]!);
    expect(open).toHaveBeenCalledWith(first);
    fireEvent.click(screen.getByRole("button", { name: "从上下文中移除 页面 A" }));
    expect(useAppStore.getState().selectedMentions).toEqual([...inline, second]);
    fireEvent.click(screen.getByRole("button", { name: "从上下文中移除 页面 B" }));
    expect(useAppStore.getState().selectedMentions).toEqual([...inline]);
  });

  it("falls back to annotation name when note is empty or whitespace", () => {
    const emptyNote = { kind: "browser_annotation" as const, name: "Point at this", path: "annotation://empty", url: "https://example.test/empty", note: "   " };
    useAppStore.setState({ actionChip: null, mentionResults: [], selectedMentions: [emptyNote] });
    const { container } = render(<ContextChipRegion />);
    const pill = container.querySelector('[data-annotation-attachment="true"]');
    expect(pill).not.toBeNull();
    expect(pill?.textContent).toBe("Point at this");
    expect(screen.queryByText(/^@/)).toBeNull();
    expect(screen.queryByRole("button", { name: "查看所有批注" })).toBeNull();
  });

  it("opens the overflow popover to list annotations, supports Escape close, and removes only browser annotations on Remove all", () => {
    const inline = [
      { name: "app.tsx", path: "src/app.tsx", kind: "file" },
      { name: "Notes", path: "plugin://notes@personal", configName: "notes@personal", kind: "plugin" },
    ] as const;
    const first = { kind: "browser_annotation" as const, name: "页面 A", path: "annotation://a", url: "https://example.test/a", note: "真实批注 A" };
    const second = { kind: "browser_annotation" as const, name: "页面 B", path: "annotation://b", url: "https://example.test/b", note: "真实批注 B" };
    const open = vi.spyOn(contextActions, "openContextReference").mockImplementation(() => {});
    useAppStore.setState({ actionChip: null, mentionResults: [], selectedMentions: [...inline, first, second] });
    render(<ContextChipRegion />);

    const trigger = screen.getByRole("button", { name: "查看所有批注" });
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(trigger);
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    const dialog = screen.getByRole("dialog", { name: "批注" });
    expect(dialog.textContent).toContain("真实批注 A");
    expect(dialog.textContent).toContain("真实批注 B");

    fireEvent.keyDown(dialog, { key: "Escape" });
    expect(screen.queryByRole("dialog", { name: "批注" })).toBeNull();
    expect(document.activeElement).toBe(trigger);

    fireEvent.click(trigger);
    const reopened = screen.getByRole("dialog", { name: "批注" });
    const rowOpenButtons = reopened.querySelectorAll(".composer-annotation-popover-open");
    fireEvent.click(rowOpenButtons[1]!);
    expect(open).toHaveBeenCalledWith(second);
    expect(screen.queryByRole("dialog", { name: "批注" })).toBeNull();

    fireEvent.click(trigger);
    fireEvent.click(screen.getByRole("button", { name: "全部移除" }));
    expect(useAppStore.getState().selectedMentions).toEqual([...inline]);
    expect(screen.queryByRole("dialog", { name: "批注" })).toBeNull();
  });
});
