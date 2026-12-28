/* @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.hoisted(() => {
  Object.defineProperty(window, "matchMedia", { configurable: true, value: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }) });
  Object.defineProperty(HTMLElement.prototype, "scrollIntoView", { configurable: true, value: vi.fn() });
});
vi.mock("../protocol/ws-outbox", () => ({ sendClientCommand: vi.fn() }));
vi.mock("../hooks/useWebSocket", () => ({ getWebSocket: () => ({ sessionId: "session-files-search" }) }));
vi.mock("../protocol/file-content-search", async original => ({ ...await original<typeof import("../protocol/file-content-search")>(), searchFileContent: vi.fn() }));
import { useAppStore } from "../stores";
import { CommandPalette } from "./CommandPalette";
import { FileBrowserControls } from "../panels/FileBrowserFrame";
import { searchFileContent, type FileContentSearchEvent } from "../protocol/file-content-search";
import { useFileContentSearchHistory } from "../panels/file-content-search-state";

const owner = { scopeId: "conversation:files-search", conversationId: "files-search", executionCwd: "/files-search", browserRoot: "/files-search" };
const target = { owner, root: "/files-search/selected", initialQuery: "needle" };
beforeEach(() => {
  localStorage.clear(); useFileContentSearchHistory.setState({ groups: [] });
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  useAppStore.setState({ conversationId: owner.conversationId, workingDirectory: owner.executionCwd,
    conversations: [{ id: owner.conversationId, title: "Files search", updatedAt: "", executionCwd: owner.executionCwd }],
    workspaceSearchTarget: null, workspaceSearchOpen: false, commandPaletteOpen: false, workspaceFileTabs: [],
    editorTabs: [{ id: "dirty", path: "keep.ts", content: "unsaved", original: "saved", loading: false }],
    draft: "keep draft", attachments: [], conversationWorkbenchStates: {}, workspaceComposerDrafts: {},
    appMode: "chat", panelSlots: [{ id: "chat", kind: "chat", focused: true }], pendingConversationSwitchId: null });
  vi.mocked(searchFileContent).mockReset().mockImplementation(() => (async function* (): AsyncGenerator<FileContentSearchEvent> {
    yield { type: "match", match: { path: `${target.root}/src/result.ts`, root: target.root, relativePath: "src/result.ts",
      line: 2, column: 3, preview: "a needle", matchRanges: [{ start: 2, end: 8 }] } };
    yield { type: "done", limited: false };
  })());
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe("Files controls to command menu to captured file tab", () => {
  it("opens the shared menu, searches disk and navigates to the original line/column without editing drafts", async () => {
    render(<><FileBrowserControls onSearch={() => useAppStore.getState().openWorkspaceSearch(target)} /><CommandPalette /></>);
    fireEvent.click(screen.getByRole("button", { name: "更多控件" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "在文件中搜索" }));
    expect(await screen.findByRole("dialog", { name: "在文件中查找" })).toBeTruthy();
    await screen.findByRole("option", { name: `${target.root}/src/result.ts:2` });
    expect(searchFileContent).toHaveBeenCalledWith(owner, expect.objectContaining({ roots: [target.root], query: "needle", fileMask: "" }), expect.any(AbortSignal));
    fireEvent.keyDown(screen.getByRole("combobox", { name: "在文件中查找" }), { key: "Enter" });
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "在文件中查找" })).toBeNull());
    expect(useAppStore.getState().workspaceFileTabs[0]).toMatchObject({ owner, path: "selected/src/result.ts", workspaceRoot: target.root,
      line: 2, column: 3, transient: false, isPreview: false });
    expect(useAppStore.getState().workspaceFileTabs[0].endLine).toBeUndefined();
    expect(useAppStore.getState().workspaceFileTabs[0].endColumn).toBeUndefined();
    expect(useAppStore.getState()).toMatchObject({ workingDirectory: owner.executionCwd, draft: "keep draft", workspaceSearchTarget: null, commandPaletteOpen: false });
    expect(useAppStore.getState().editorTabs[0].content).toBe("unsaved");
  });

  it("closes and cancels the captured search when the active conversation changes", async () => {
    vi.mocked(searchFileContent).mockImplementation(() => (async function* (): AsyncGenerator<FileContentSearchEvent> {
      await new Promise<void>(() => {});
    })());
    act(() => useAppStore.getState().openWorkspaceSearch(target));
    render(<CommandPalette />);
    await screen.findByRole("progressbar");
    await waitFor(() => expect(searchFileContent).toHaveBeenCalledOnce());
    const signal = vi.mocked(searchFileContent).mock.calls[0][2];
    act(() => useAppStore.setState({ conversationId: "other" }));
    await waitFor(() => expect(useAppStore.getState().workspaceSearchTarget).toBeNull());
    expect(signal.aborted).toBe(true);
    expect(screen.queryByRole("dialog", { name: "在文件中查找" })).toBeNull();
  });

  it("keeps the workspace search menu open during keyCode 229 and isComposing keys, then navigates on plain Enter", async () => {
    vi.mocked(searchFileContent).mockImplementation(() => (async function* (): AsyncGenerator<FileContentSearchEvent> {
      yield {
        type: "match",
        match: {
          path: `${target.root}/src/one.ts`,
          root: target.root,
          relativePath: "src/one.ts",
          line: 2,
          column: 3,
          preview: "候选 one",
          matchRanges: [{ start: 0, end: 2 }],
        },
      };
      yield {
        type: "match",
        match: {
          path: `${target.root}/src/two.ts`,
          root: target.root,
          relativePath: "src/two.ts",
          line: 4,
          column: 5,
          preview: "候选 two",
          matchRanges: [{ start: 0, end: 2 }],
        },
      };
      yield { type: "done", limited: false };
    })());

    act(() => useAppStore.getState().openWorkspaceSearch({ ...target, initialQuery: "候选" }));
    render(<CommandPalette />);
    const dialog = await screen.findByRole("dialog", { name: "在文件中查找" });
    await screen.findByRole("option", { name: `${target.root}/src/one.ts:2` });
    await screen.findByRole("option", { name: `${target.root}/src/two.ts:4` });
    const input = screen.getByRole("combobox", { name: "在文件中查找" }) as HTMLInputElement;
    const initialDescendant = input.getAttribute("aria-activedescendant");

    for (const imeEvent of [
      { key: "Enter", keyCode: 229 },
      { key: "ArrowDown", keyCode: 229 },
      { key: "Enter", keyCode: 229 },
      { key: "ArrowDown", isComposing: true },
      { key: "Enter", isComposing: true },
      { key: "Escape", keyCode: 229 },
      { key: "Escape", isComposing: true },
    ]) {
      fireEvent.keyDown(input, imeEvent);
      expect(screen.getByRole("dialog", { name: "在文件中查找" })).toBe(dialog);
      expect(useAppStore.getState().workspaceSearchTarget).not.toBeNull();
      expect(useAppStore.getState().workspaceFileTabs).toEqual([]);
      expect(input.getAttribute("aria-activedescendant")).toBe(initialDescendant);
      expect(useFileContentSearchHistory.getState().groups).toEqual([]);
      expect(useAppStore.getState().draft).toBe("keep draft");
      expect(useAppStore.getState().editorTabs[0].content).toBe("unsaved");
    }

    fireEvent.keyDown(input, { key: "ArrowDown" });
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "在文件中查找" })).toBeNull());
    expect(useAppStore.getState().workspaceFileTabs[0]).toMatchObject({
      owner,
      path: "selected/src/two.ts",
      workspaceRoot: target.root,
      line: 4,
      column: 5,
      transient: false,
      isPreview: false,
    });
    expect(useAppStore.getState().draft).toBe("keep draft");
    expect(useAppStore.getState().editorTabs[0].content).toBe("unsaved");
  });
});
