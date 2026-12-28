/* @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { QuickOpen } from "./QuickOpen";
import { useAppStore } from "../stores";
import { resetEditorDraftStorageForTests } from "../stores/editor-drafts";

const mocks = vi.hoisted(() => ({ search: vi.fn() }));
vi.mock("../protocol/workspace", () => ({ searchWorkspaceFiles: (...args: unknown[]) => mocks.search(...args) }));
vi.mock("../desktop/runtime", () => ({ desktop: () => undefined, isDesktop: () => false, fsSearchFiles: vi.fn() }));

const tabs = () => Array.from({ length: 40 }, (_, i) => ({ id: `file-${i}`, path: `/workspace/file-${String(i).padStart(2, "0")}.ts`,
  content: `source ${i}`, original: `source ${i}`, loading: false, lastActivated: 40 - i }));

describe("QuickOpen keyboard ownership with a stationary pointer", () => {
  beforeEach(() => {
    Object.defineProperty(HTMLElement.prototype, "scrollIntoView", { configurable: true, value: vi.fn() });
    mocks.search.mockReset();
    useAppStore.setState({ quickOpenVisible: true, quickOpenResults: [], quickOpenLoading: false, editorTabs: tabs(),
      editorOpenRequests: [], selectedMentions: [], workingDirectory: "/workspace", conversationId: "pointer-owner",
      runtimeCapabilities: {} });
  });
  afterEach(async () => { cleanup(); await resetEditorDraftStorageForTests(); });

  it.each([false, true])("keeps 24 keyboard steps and the Enter target with Shift=%s", (shift) => {
    render(<QuickOpen />);
    const input = screen.getByRole("combobox"), options = screen.getAllByRole("option");
    fireEvent.mouseEnter(options[0], { clientX: 150, clientY: 200 });
    fireEvent.mouseMove(options[0], { clientX: 150, clientY: 200 });
    for (let i = 1; i <= 24; i++) {
      fireEvent.keyDown(input, { key: "ArrowDown" });
      // JSDOM does not scroll/hit-test. This is the actual row event created
      // by browser scrolling under a stationary mouse, verified separately.
      fireEvent.mouseEnter(options[Math.floor(i / 7)], { clientX: 150, clientY: 200 });
      expect(input.getAttribute("aria-activedescendant")).toBe(`qo-${i}`);
      expect(options[i].getAttribute("aria-selected")).toBe("true");
      expect(options.filter(option => option.getAttribute("aria-selected") === "true")).toHaveLength(1);
    }
    fireEvent.keyDown(input, { key: "Enter", shiftKey: shift });
    const state = useAppStore.getState();
    expect(state.quickOpenVisible).toBe(false);
    if (shift) {
      expect(state.selectedMentions.at(-1)?.path).toBe("/workspace/file-24.ts");
      expect(state.editorOpenRequests).toHaveLength(0);
    } else {
      expect(state.editorOpenRequests.at(-1)).toMatchObject({ path: "file-24.ts", exact: true });
      expect(state.workingDirectory).toBe("/workspace");
    }
  });

  it("ignores same-coordinate mouse moves after keyboard navigation and restores real movement selection", () => {
    render(<QuickOpen />);
    const input = screen.getByRole("combobox"), options = screen.getAllByRole("option");
    fireEvent.mouseMove(options[0], { clientX: 150, clientY: 200 });
    for (let i = 0; i < 12; i++) fireEvent.keyDown(input, { key: "ArrowDown" });
    fireEvent.mouseMove(options[2], { clientX: 150, clientY: 200 });
    expect(input.getAttribute("aria-activedescendant")).toBe("qo-12");
    fireEvent.mouseEnter(options[11], { clientX: 150, clientY: 220 });
    expect(input.getAttribute("aria-activedescendant")).toBe("qo-11");
    fireEvent.keyDown(input, { key: "ArrowUp" });
    fireEvent.mouseEnter(options[3], { clientX: 150, clientY: 220 });
    expect(input.getAttribute("aria-activedescendant")).toBe("qo-10");
  });

  it("keeps list boundaries and composition handling while a pointer rests on a result", () => {
    render(<QuickOpen />);
    const input = screen.getByRole("combobox"), options = screen.getAllByRole("option");
    fireEvent.mouseEnter(options[0], { clientX: 150, clientY: 200 });
    fireEvent.keyDown(input, { key: "ArrowUp" });
    fireEvent.mouseEnter(options[5], { clientX: 150, clientY: 200 });
    expect(input.getAttribute("aria-activedescendant")).toBe("qo-0");
    for (let i = 0; i < 50; i++) fireEvent.keyDown(input, { key: "ArrowDown" });
    fireEvent.mouseEnter(options[5], { clientX: 150, clientY: 200 });
    expect(input.getAttribute("aria-activedescendant")).toBe("qo-39");
    fireEvent.keyDown(input, { key: "Enter", isComposing: true });
    expect(useAppStore.getState().editorOpenRequests).toHaveLength(0);
    fireEvent.keyDown(input, { key: "Escape" });
    expect(useAppStore.getState().quickOpenVisible).toBe(false);
  });

  it("uses the same protection for fetched search results and resets pointer ownership for a new query", async () => {
    mocks.search.mockResolvedValue(tabs().map(tab => ({ path: tab.path, name: tab.path.split("/").at(-1)!, type: "file" })));
    render(<QuickOpen />);
    const input = screen.getByRole("combobox");
    fireEvent.change(input, { target: { value: "file" } });
    await waitFor(() => expect(mocks.search).toHaveBeenCalledOnce());
    await waitFor(() => expect(screen.getAllByRole("option")).toHaveLength(40));
    const options = screen.getAllByRole("option");
    fireEvent.mouseEnter(options[0], { clientX: 150, clientY: 200 });
    for (let i = 0; i < 17; i++) fireEvent.keyDown(input, { key: "ArrowDown" });
    fireEvent.mouseEnter(options[2], { clientX: 150, clientY: 200 });
    expect(input.getAttribute("aria-activedescendant")).toBe("qo-17");
    fireEvent.change(input, { target: { value: "file next" } });
    await waitFor(() => expect(mocks.search).toHaveBeenCalledTimes(2));
    fireEvent.mouseEnter(screen.getAllByRole("option")[3], { clientX: 150, clientY: 200 });
    expect(input.getAttribute("aria-activedescendant")).toBe("qo-3");
    act(() => useAppStore.setState({ quickOpenVisible: false }));
  });
});
