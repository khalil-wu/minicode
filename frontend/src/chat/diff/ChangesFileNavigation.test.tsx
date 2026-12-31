// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MotionValue } from "motion/react";
import { ChangesFileJump, ChangedFilesTree, buildChangedFilesTree, type ChangesFileEntry } from "./ChangesFileNavigation";
import { rankChangedFilePaths } from "./changes-file-matcher";
import { useAppStore } from "../../stores";

const movement = vi.hoisted(() => ({ animate: vi.fn() }));
const workspaceIo = vi.hoisted(() => ({
  listWorkspaceTree: vi.fn(),
  searchWorkspaceFiles: vi.fn(),
}));
const fileIo = vi.hoisted(() => ({ readOriginal: vi.fn(), save: vi.fn(), upload: vi.fn() }));
const desktopFixture = vi.hoisted(() => ({
  targets: {
    fileOpenTargets: [
      { id: "minicode", label: "MiniCode", kind: "editor" },
      { id: "cursor", label: "Cursor", kind: "editor" },
      { id: "system", label: "Default application", kind: "systemDefault" },
    ],
    terminalShellTargets: [],
  },
}));
vi.mock("motion/react", async original => ({ ...await original<typeof import("motion/react")>(),
  animate: movement.animate }));
vi.mock("../../protocol/workspace", async original => ({
  ...await original<typeof import("../../protocol/workspace")>(),
  listWorkspaceTree: (...args: unknown[]) => workspaceIo.listWorkspaceTree(...args),
  searchWorkspaceFiles: (...args: unknown[]) => workspaceIo.searchWorkspaceFiles(...args),
}));
vi.mock("../../protocol/file-workspace", async original => ({
  ...await original<typeof import("../../protocol/file-workspace")>(),
  readFileWorkspaceOriginal: (...args: unknown[]) => fileIo.readOriginal(...args),
}));
vi.mock("../../lib/save-blob", () => ({ saveBlobFile: (...args: unknown[]) => fileIo.save(...args) }));
vi.mock("../../composer/uploads", () => ({ uploadComposerFiles: (...args: unknown[]) => fileIo.upload(...args) }));
vi.mock("../../hooks/useDesktopPreferenceTargets", () => ({ useDesktopPreferenceTargets: () => ({ targets: desktopFixture.targets }) }));

const entries: ChangesFileEntry[] = [
  { path: "src/chat/ChatPane.tsx", additions: 12, deletions: 3, commentCount: 2 },
  { path: "src/chat/diff/CodeDiff.tsx", additions: 1, deletions: 0 },
  { path: "tests/ChatPane.test.tsx", additions: null, deletions: null },
  { path: "README.md", additions: 2, deletions: 1 },
];
const previousReducedMotion = useAppStore.getState().reducedMotion;
let anchor: HTMLButtonElement;

beforeEach(() => {
  anchor = document.createElement("button");
  anchor.textContent = "Jump trigger";
  document.body.append(anchor);
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  vi.stubGlobal("matchMedia", () => ({ matches: true, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {} }));
  vi.stubGlobal("PointerEvent", MouseEvent);
  Object.defineProperty(HTMLElement.prototype, "scrollIntoView", { configurable: true, value: vi.fn() });
  movement.animate.mockReset().mockReturnValue({ stop: vi.fn() });
  workspaceIo.listWorkspaceTree.mockReset();
  workspaceIo.searchWorkspaceFiles.mockReset().mockResolvedValue([]);
  fileIo.readOriginal.mockReset();
  fileIo.save.mockReset().mockResolvedValue(true);
  fileIo.upload.mockReset();
  useAppStore.setState({ reducedMotion: true, fileTreeVersion: 0 });
});
afterEach(() => {
  cleanup(); anchor.remove();
  useAppStore.setState({ reducedMotion: previousReducedMotion });
  vi.restoreAllMocks(); vi.unstubAllGlobals();
});

const selectedJumpPath = () => screen.getAllByRole("option").find(option => option.getAttribute("aria-selected") === "true")?.getAttribute("aria-label");

describe("ChangesFileJump", () => {
  it("portals the current scope only and uses the Source matcher for filename/parent ranking", () => {
    const choose = vi.fn(), close = vi.fn();
    const { container, rerender } = render(<ChangesFileJump anchor={anchor} entries={entries}
      activePath="not-in-current-scope.ts" onSelect={choose} onClose={close} />);
    const dialog = screen.getByRole("dialog");
    expect(dialog.parentElement).toBe(document.body);
    expect(container.contains(dialog)).toBe(false);
    expect(screen.getAllByRole("option").map(option => option.getAttribute("aria-label")))
      .toEqual(rankChangedFilePaths(entries.map(entry => entry.path), ""));
    const input = screen.getByRole("combobox");
    fireEvent.change(input, { target: { value: "CP" } });
    expect(screen.getAllByRole("option").map(option => option.getAttribute("aria-label")))
      .toEqual(rankChangedFilePaths(entries.map(entry => entry.path), "CP"));
    expect(dialog.querySelector(".mc-changes-file-counts")).toBeNull();
    rerender(<ChangesFileJump anchor={anchor} entries={[{ path: "other-scope/CP.ts" }]} onSelect={choose} onClose={close} />);
    expect(screen.queryByRole("option", { name: "src/chat/ChatPane.tsx" })).toBeNull();
    fireEvent.click(screen.getByRole("option", { name: "other-scope/CP.ts" }));
    expect(choose).toHaveBeenCalledExactlyOnceWith("other-scope/CP.ts");
    expect(close).toHaveBeenCalledOnce();
    expect(document.activeElement).toBe(anchor);
  });

  it("keeps search focus, does not wrap arrows, and supports Source command shortcuts", () => {
    const choose = vi.fn();
    render(<ChangesFileJump anchor={anchor} entries={entries} onSelect={choose} onClose={vi.fn()} />);
    const input = screen.getByRole("combobox");
    const ordered = rankChangedFilePaths(entries.map(entry => entry.path), "");
    expect(document.activeElement).toBe(input);
    expect(selectedJumpPath()).toBe(ordered[0]);
    fireEvent.keyDown(input, { key: "ArrowUp" });
    expect(selectedJumpPath()).toBe(ordered[0]);
    fireEvent.keyDown(input, { key: "j", ctrlKey: true });
    expect(selectedJumpPath()).toBe(ordered[1]);
    fireEvent.keyDown(input, { key: "p", ctrlKey: true });
    expect(selectedJumpPath()).toBe(ordered[0]);
    fireEvent.keyDown(input, { key: "ArrowDown", metaKey: true });
    expect(selectedJumpPath()).toBe(ordered.at(-1));
    fireEvent.keyDown(input, { key: "ArrowDown" });
    expect(selectedJumpPath()).toBe(ordered.at(-1));
    fireEvent.keyDown(input, { key: "Home" });
    expect(selectedJumpPath()).toBe(ordered[0]);
    fireEvent.keyDown(input, { key: "Enter", keyCode: 229 });
    expect(choose).not.toHaveBeenCalled();
    fireEvent.keyDown(input, { key: "Enter" });
    expect(choose).toHaveBeenCalledExactlyOnceWith(ordered[0]);
    expect(input.getAttribute("aria-activedescendant")).toBe(screen.getByRole("option", { name: ordered[0] }).id);
  });

  it("closes Escape without selecting and resets query when reopened", () => {
    const choose = vi.fn(), close = vi.fn();
    const first = render(<ChangesFileJump anchor={anchor} entries={entries} onSelect={choose} onClose={close} />);
    fireEvent.change(screen.getByRole("combobox"), { target: { value: "no-such-file" } });
    expect(screen.queryAllByRole("option")).toHaveLength(0);
    fireEvent.keyDown(screen.getByRole("combobox"), { key: "Escape" });
    expect(choose).not.toHaveBeenCalled(); expect(close).toHaveBeenCalledOnce();
    expect(document.activeElement).toBe(anchor);
    first.unmount();
    render(<ChangesFileJump anchor={anchor} entries={entries} onSelect={choose} onClose={close} />);
    expect((screen.getByRole("combobox") as HTMLInputElement).value).toBe("");
    expect(screen.getAllByRole("option")).toHaveLength(entries.length);
  });
});

describe("ChangedFilesTree", () => {
  it("does not inspect file paths while the tree is closed, then renders the current entries when opened", () => {
    const readPath = vi.fn(() => "src/latest.ts");
    const latest = [{ get path() { return readPath(); } }];
    const props = { entries: latest, parentWidth: 1000, onSelect: vi.fn(), onClose: vi.fn() };
    const view = render(<ChangedFilesTree {...props} open={false} />);
    expect(readPath).not.toHaveBeenCalled();
    view.rerender(<ChangedFilesTree {...props} entries={[...latest]} open={false} />);
    expect(readPath).not.toHaveBeenCalled();
    view.rerender(<ChangedFilesTree {...props} open />);
    expect(screen.getByRole("treeitem", { name: "src/latest.ts" })).toBeTruthy();
  });

  it("groups a broad directory tree without changing path identities, directory order or file rank", () => {
    const paths = Array.from({ length: 2000 }, (_, index) => `packages/pkg-${String(1999 - index).padStart(4, "0")}/src/file.ts`);
    const input = paths.map(path => ({ path }));
    const roots = buildChangedFilesTree(input, paths);
    expect(roots).toHaveLength(1);
    const root = roots[0];
    expect(root.kind).toBe("directory");
    if (root.kind !== "directory") throw new Error("Expected packages");
    expect(root.children).toHaveLength(2000);
    expect(root.children[0]).toMatchObject({ key: "packages/pkg-0000/src/", name: "pkg-0000/src" });
    expect(root.children.at(-1)).toMatchObject({ key: "packages/pkg-1999/src/", name: "pkg-1999/src" });
    for (const directory of root.children) {
      if (directory.kind !== "directory") throw new Error("Expected package directory");
      expect(directory.children).toEqual([{ kind: "file", key: `${directory.key}file.ts`, name: "file.ts", entry: expect.objectContaining({ path: `${directory.key}file.ts` }) }]);
    }
  });

  it("flattens empty parent chains, expands parents, shows real counts, and allows repeated active selection", () => {
    const choose = vi.fn();
    render(<ChangedFilesTree open entries={entries} activePath={entries[0].path} parentWidth={1000} onSelect={choose} onClose={vi.fn()} />);
    expect(screen.getByRole("treeitem", { name: "src/chat" }).getAttribute("aria-expanded")).toBe("true");
    const file = screen.getByRole("treeitem", { name: entries[0].path });
    expect(file.getAttribute("aria-selected")).toBe("true");
    expect(within(file).getByText("+12")).toBeTruthy();
    expect(within(file).getByText("-3")).toBeTruthy();
    expect(within(file).getByLabelText("2 条评论")).toBeTruthy();
    expect(within(screen.getByRole("treeitem", { name: entries[1].path })).queryByText("-0")).toBeNull();
    fireEvent.click(file); fireEvent.click(file);
    expect(choose.mock.calls).toEqual([[entries[0].path], [entries[0].path]]);
    fireEvent.click(screen.getByRole("treeitem", { name: "src/chat" }));
    expect(screen.queryByRole("treeitem", { name: entries[0].path })).toBeNull();
    expect(choose).toHaveBeenCalledTimes(2);
  });

  it("takes the first current entry when the active path leaves the scope and filters with the shared matcher", () => {
    const choose = vi.fn(), close = vi.fn();
    const { rerender } = render(<ChangedFilesTree open entries={entries} activePath="outside.ts" parentWidth={1000} onSelect={choose} onClose={close} />);
    expect(screen.getByRole("treeitem", { name: entries[0].path }).getAttribute("aria-selected")).toBe("true");
    const filter = screen.getByRole("textbox");
    fireEvent.change(filter, { target: { value: "CD" } });
    const matching = new Set(rankChangedFilePaths(entries.map(entry => entry.path), "CD"));
    for (const entry of entries) expect(Boolean(screen.queryByRole("treeitem", { name: entry.path }))).toBe(matching.has(entry.path));
    rerender(<ChangedFilesTree open entries={[{ path: "current/CD.ts" }]} activePath={entries[0].path}
      parentWidth={1000} onSelect={choose} onClose={close} />);
    expect(screen.queryByRole("treeitem", { name: entries[1].path })).toBeNull();
    fireEvent.click(screen.getByRole("treeitem", { name: "current/CD.ts" }));
    expect(choose).toHaveBeenCalledExactlyOnceWith("current/CD.ts");
  });

  it("moves through directory hierarchy by keyboard without selecting a file prematurely", () => {
    const choose = vi.fn();
    render(<ChangedFilesTree open entries={entries} parentWidth={1000} onSelect={choose} onClose={vi.fn()} />);
    const directory = screen.getByRole("treeitem", { name: "src/chat" });
    directory.focus();
    fireEvent.keyDown(directory, { key: "ArrowLeft" });
    expect(directory.getAttribute("aria-expanded")).toBe("false");
    fireEvent.keyDown(directory, { key: "ArrowRight" });
    expect(directory.getAttribute("aria-expanded")).toBe("true");
    fireEvent.keyDown(directory, { key: "ArrowRight" });
    expect(document.activeElement?.getAttribute("aria-level")).toBe("2");
    expect(choose).not.toHaveBeenCalled();
  });

  it("clamps drag width to Source bounds, closes below 100, and restores the original cursor on cleanup", () => {
    const close = vi.fn();
    const { unmount } = render(<ChangedFilesTree open entries={entries} parentWidth={500} onSelect={vi.fn()} onClose={close} />);
    const separator = screen.getByRole("separator");
    expect(separator.getAttribute("aria-valuenow")).toBe("250");
    fireEvent.pointerDown(separator, { button: 0, clientX: 400 });
    fireEvent.pointerMove(window, { clientX: 0 });
    expect(separator.getAttribute("aria-valuenow")).toBe("300");
    fireEvent.pointerUp(window);
    fireEvent.pointerDown(separator, { button: 0, clientX: 400 });
    fireEvent.pointerMove(window, { clientX: 550 });
    expect(separator.getAttribute("aria-valuenow")).toBe("200");
    expect(close).not.toHaveBeenCalled();
    fireEvent.pointerMove(window, { clientX: 601 });
    expect(close).toHaveBeenCalledOnce();
    unmount();
    expect(document.body.style.cursor).toBe("");
    expect(document.body.style.userSelect).toBe("");
  });

  it("shares one Source spring progress between width and opacity and retains the closing pane until zero", () => {
    useAppStore.setState({ reducedMotion: false });
    const props = { entries, parentWidth: 1000, onSelect: vi.fn(), onClose: vi.fn() };
    const { rerender } = render(<ChangedFilesTree {...props} open />);
    rerender(<ChangedFilesTree {...props} open={false} />);
    expect(screen.getByRole("complementary", { hidden: true })).toBeTruthy();
    const [progress, target, options] = movement.animate.mock.calls.at(-1) as [MotionValue<number>, number,
      { type: string; duration: number; bounce: number; onComplete: () => void }];
    expect(target).toBe(0);
    expect(options).toMatchObject({ type: "spring", duration: .5, bounce: .1 });
    act(() => { progress.set(0); options.onComplete(); });
    expect(screen.queryByRole("complementary", { hidden: true })).toBeNull();
  });

  it("W5FE2-08: expands collapsed directories during search, supports keyboard separator resize, and keeps Jump toggleable on anchor blur", () => {
    const onClose = vi.fn();
    render(<ChangedFilesTree open entries={entries} activePath={entries[0].path} parentWidth={1000} onSelect={vi.fn()} onClose={onClose} />);
    fireEvent.click(screen.getByRole("treeitem", { name: "src/chat" }));
    expect(screen.queryByRole("treeitem", { name: "src/chat/ChatPane.tsx" })).toBeNull();
    const filter = screen.getByRole("textbox");
    fireEvent.change(filter, { target: { value: "ChatPane" } });
    expect(screen.getByRole("treeitem", { name: "src/chat/ChatPane.tsx" })).toBeTruthy();
    fireEvent.change(filter, { target: { value: "" } });
    expect(screen.queryByRole("treeitem", { name: "src/chat/ChatPane.tsx" })).toBeNull();
    const sep = screen.getByRole("separator", { name: "调整文件树宽度" });
    expect(sep.tabIndex).toBe(0);
    const before = Number(sep.getAttribute("aria-valuenow"));
    fireEvent.keyDown(sep, { key: "ArrowLeft" });
    expect(Number(sep.getAttribute("aria-valuenow"))).toBeGreaterThan(before);

    const jumpClose = vi.fn();
    render(<ChangesFileJump anchor={anchor} entries={entries} onSelect={vi.fn()} onClose={jumpClose} />);
    fireEvent.blur(screen.getByRole("dialog"), { relatedTarget: anchor });
    expect(jumpClose).not.toHaveBeenCalled();
  });

  it("AUDIT261205-FE-013: lazily expands nested workspace directories in All files mode, opens unchanged deep files, handles permission errors/abort/refresh, and searches nested files", async () => {
    const onSelect = vi.fn();
    const onOpenWorkspaceFile = vi.fn();
    const abortSignals: Record<string, AbortSignal[]> = {};
    let revision = 1;
    let releaseSlowDir: (() => void) | null = null;
    let restrictedFails = true;

    workspaceIo.listWorkspaceTree.mockImplementation(
      (_root: string, dirPath: string, _owner?: unknown, signal?: AbortSignal) => {
        if (signal) {
          (abortSignals[dirPath] ??= []).push(signal);
        }
        if (dirPath === ".") {
          return Promise.resolve({
            name: "repo",
            path: ".",
            is_dir: true,
            children: [
              { name: "src", path: "src", is_dir: true, has_children: true, children: [] },
              { name: "restricted", path: "restricted", is_dir: true, has_children: false, children: [] },
              { name: "slow", path: "slow", is_dir: true, has_children: true, children: [] },
              { name: "README.md", path: "README.md", is_dir: false },
            ],
          });
        }
        if (dirPath === "src") {
          return Promise.resolve({
            name: "src",
            path: "src",
            is_dir: true,
            children: [
              { name: "lib", path: "src/lib", is_dir: true, has_children: true, children: [] },
              { name: "changed.ts", path: "src/changed.ts", is_dir: false },
              { name: "sibling.ts", path: "src/sibling.ts", is_dir: false },
            ],
          });
        }
        if (dirPath === "src/lib") {
          return Promise.resolve({
            name: "lib",
            path: "src/lib",
            is_dir: true,
            children: [
              { name: "helper.ts", path: "src/lib/helper.ts", is_dir: false },
              ...(revision >= 2 ? [{ name: "added-later.ts", path: "src/lib/added-later.ts", is_dir: false }] : []),
            ],
          });
        }
        if (dirPath === "restricted") {
          if (restrictedFails) {
            return Promise.reject(new Error("Permission denied: restricted"));
          }
          return Promise.resolve({
            name: "restricted",
            path: "restricted",
            is_dir: true,
            children: [{ name: "unlocked.ts", path: "restricted/unlocked.ts", is_dir: false }],
          });
        }
        if (dirPath === "slow") {
          return new Promise((resolve, reject) => {
            signal?.addEventListener("abort", () => {
              const err = new Error("Aborted");
              err.name = "AbortError";
              reject(err);
            });
            releaseSlowDir = () => resolve({
              name: "slow",
              path: "slow",
              is_dir: true,
              children: [{ name: "late.ts", path: "slow/late.ts", is_dir: false }],
            });
          });
        }
        return Promise.resolve({ name: dirPath, path: dirPath, is_dir: true, children: [] });
      },
    );

    const changedEntries: ChangesFileEntry[] = [
      { path: "src/changed.ts", additions: 5, deletions: 2 },
    ];
    const view = render(
      <ChangedFilesTree
        open
        entries={changedEntries}
        parentWidth={1000}
        onSelect={onSelect}
        onClose={vi.fn()}
        workspaceRoot="/repo"
        onOpenWorkspaceFile={onOpenWorkspaceFile}
      />,
    );

    // Switch to All files mode.
    fireEvent.click(screen.getByRole("tab", { name: "全部文件" }));

    // Root directory renders README.md AND preserves directory nodes (src, restricted, slow) without dropping empty children=[].
    expect(await screen.findByRole("treeitem", { name: "README.md" })).toBeTruthy();
    const srcDir = screen.getByRole("treeitem", { name: "src" });
    expect(srcDir.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByRole("treeitem", { name: "src/lib/helper.ts" })).toBeNull();

    // Expand src via keyboard ArrowRight -> fetches "src" level, shows unchanged sibling + changed file with counts + nested lib dir.
    srcDir.focus();
    fireEvent.keyDown(srcDir, { key: "ArrowRight" });
    expect(await screen.findByRole("treeitem", { name: "src/sibling.ts" })).toBeTruthy();
    const changedItem = screen.getByRole("treeitem", { name: "src/changed.ts" });
    expect(within(changedItem).getByText("+5")).toBeTruthy();
    expect(within(changedItem).getByText("-2")).toBeTruthy();

    // Expand src/lib -> fetches "src/lib" level, reveals unchanged deep file src/lib/helper.ts.
    fireEvent.click(screen.getByRole("treeitem", { name: "lib" }));
    const helperItem = await screen.findByRole("treeitem", { name: "src/lib/helper.ts" });

    // Clicking unchanged nested file opens it via onOpenWorkspaceFile; clicking changed file jumps via onSelect.
    fireEvent.click(helperItem);
    expect(onOpenWorkspaceFile).toHaveBeenCalledExactlyOnceWith("src/lib/helper.ts");
    expect(onSelect).not.toHaveBeenCalled();

    fireEvent.click(changedItem);
    expect(onSelect).toHaveBeenCalledExactlyOnceWith("src/changed.ts");

    // Permission error on expanding restricted dir surfaces inline alert with Retry button.
    fireEvent.click(screen.getByRole("treeitem", { name: "restricted" }));
    const alertRow = await screen.findByRole("alert");
    expect(alertRow.textContent).toContain("Permission denied: restricted");
    restrictedFails = false;
    fireEvent.click(within(alertRow).getByRole("button", { name: "重试" }));
    expect(await screen.findByRole("treeitem", { name: "restricted/unlocked.ts" })).toBeTruthy();

    // Collapsing an in-flight slow directory aborts its AbortSignal and ignores late resolution.
    const slowDir = screen.getByRole("treeitem", { name: "slow" });
    fireEvent.click(slowDir);
    await waitFor(() => expect(abortSignals.slow?.length).toBe(1));
    expect(screen.getByRole("status").textContent).toContain("正在加载");
    fireEvent.click(slowDir);
    expect(abortSignals.slow[0].aborted).toBe(true);
    act(() => { releaseSlowDir?.(); });
    expect(screen.queryByRole("treeitem", { name: "slow/late.ts" })).toBeNull();

    // Directory update (fileTreeVersion / refreshVersion) invalidates cache and re-reads expanded dirs.
    revision = 2;
    act(() => { useAppStore.setState({ fileTreeVersion: 1 }); });
    expect(await screen.findByRole("treeitem", { name: "src/lib/added-later.ts" })).toBeTruthy();

    // Filtering in All files mode queries workspace search for deep unexpanded matches.
    workspaceIo.searchWorkspaceFiles.mockResolvedValueOnce([
      { path: "deep/unexpanded/target.ts", name: "target.ts", score: 1, kind: "file" },
    ]);
    fireEvent.change(screen.getByRole("textbox", { name: "筛选文件" }), { target: { value: "target" } });
    expect(await screen.findByRole("treeitem", { name: "deep/unexpanded/target.ts" })).toBeTruthy();
    fireEvent.click(screen.getByRole("treeitem", { name: "deep/unexpanded/target.ts" }));
    expect(onOpenWorkspaceFile).toHaveBeenLastCalledWith("deep/unexpanded/target.ts");

    view.unmount();
  });

  it("ChangesFileJump guards Escape against IME composition (stopping propagation) and defaultPrevented, restoring anchor focus on Escape", () => {
    const close = vi.fn();
    const parentKeySpy = vi.fn();
    render(
      <div onKeyDown={parentKeySpy}>
        <ChangesFileJump anchor={anchor} entries={entries} onSelect={vi.fn()} onClose={close} />
      </div>,
    );
    const input = screen.getByRole("combobox");
    input.focus();

    // IME composing Escape must neither close nor bubble to parent
    fireEvent.keyDown(input, { key: "Escape", isComposing: true });
    fireEvent.keyDown(input, { key: "Escape", keyCode: 229 });
    fireEvent.keyDown(input, { key: "Escape", key: "Process" });
    expect(close).not.toHaveBeenCalled();

    // Verify React stopPropagation on composing Escape (portaled dialog bubbles through React tree)
    parentKeySpy.mockClear();
    const imeEsc = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    Object.defineProperty(imeEsc, "isComposing", { value: true });
    act(() => { input.dispatchEvent(imeEsc); });
    expect(parentKeySpy).not.toHaveBeenCalled();
    expect(close).not.toHaveBeenCalled();

    // defaultPrevented Escape does not close
    const prevented = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    prevented.preventDefault();
    act(() => { input.dispatchEvent(prevented); });
    expect(close).not.toHaveBeenCalled();

    // Normal Escape closes, prevents default, stops propagation, and restores anchor focus
    parentKeySpy.mockClear();
    const esc = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    act(() => { input.dispatchEvent(esc); });
    expect(esc.defaultPrevented).toBe(true);
    expect(parentKeySpy).not.toHaveBeenCalled();
    expect(close).toHaveBeenCalledTimes(1);
    expect(document.activeElement).toBe(anchor);
  });

  it("F76: opens the Codex review context menu on file and directory rows with open-in, save-as, copy-path and add-to-chat", async () => {
    const clipboard = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: clipboard } });
    fileIo.readOriginal.mockResolvedValue(new Blob(["hello"], { type: "text/plain" }));
    const onOpenWorkspaceFile = vi.fn();
    const owner = { scopeId: "conversation:conv-a", conversationId: "conv-a", executionCwd: "/repo", browserRoot: "/repo" };
    render(<ChangedFilesTree open entries={entries} activePath={entries[0].path} parentWidth={1000}
      onSelect={vi.fn()} onClose={vi.fn()} workspaceRoot="/repo" fileOwner={owner} onOpenWorkspaceFile={onOpenWorkspaceFile} />);
    const fileRow = screen.getByRole("treeitem", { name: entries[0].path });

    fireEvent.contextMenu(fileRow, { clientX: 40, clientY: 60 });
    expect(screen.getAllByRole("menuitem").map(item => item.textContent)).toEqual([
      "在 MiniCode 中打开", "打开方式", "另存为…", "复制路径", "添加到聊天",
    ]);
    fireEvent.click(screen.getByRole("menuitem", { name: "在 MiniCode 中打开" }));
    expect(onOpenWorkspaceFile).toHaveBeenCalledExactlyOnceWith(entries[0].path);

    fireEvent.contextMenu(fileRow, { clientX: 40, clientY: 60 });
    fireEvent.click(screen.getByRole("menuitem", { name: "复制路径" }));
    await waitFor(() => expect(clipboard).toHaveBeenCalledWith("/repo/src/chat/ChatPane.tsx"));

    fireEvent.contextMenu(fileRow, { clientX: 40, clientY: 60 });
    fireEvent.click(screen.getByRole("menuitem", { name: "另存为…" }));
    await waitFor(() => expect(fileIo.save).toHaveBeenCalledWith(expect.any(Blob), "ChatPane.tsx"));
    expect(fileIo.readOriginal).toHaveBeenCalledWith(owner, entries[0].path);

    fireEvent.contextMenu(fileRow, { clientX: 40, clientY: 60 });
    fireEvent.click(screen.getByRole("menuitem", { name: "添加到聊天" }));
    await waitFor(() => expect(fileIo.upload).toHaveBeenCalledWith([expect.any(File)]));

    const openWith = (() => {
      fireEvent.contextMenu(fileRow, { clientX: 40, clientY: 60 });
      return screen.getByRole("menuitem", { name: "打开方式" });
    })();
    openWith.focus();
    fireEvent.keyDown(openWith, { key: "ArrowRight" });
    expect(await screen.findByRole("menuitem", { name: "Cursor" })).toBeTruthy();
    expect(screen.getByRole("menuitem", { name: "Default application" })).toBeTruthy();

    // Directories expose only Copy path and strip the trailing slash from the absolute path.
    fireEvent.contextMenu(screen.getByRole("treeitem", { name: "src/chat" }), { clientX: 40, clientY: 70 });
    expect(screen.getAllByRole("menuitem").map(item => item.textContent)).toEqual(["复制路径"]);
    clipboard.mockClear();
    fireEvent.click(screen.getByRole("menuitem", { name: "复制路径" }));
    await waitFor(() => expect(clipboard).toHaveBeenCalledWith("/repo/src/chat"));
  });
});
