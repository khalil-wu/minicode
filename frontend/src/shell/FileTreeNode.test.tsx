/* @vitest-environment jsdom */

import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.hoisted(() => {
  Object.defineProperty(globalThis, "matchMedia", {
    configurable: true,
    value: () => ({
      matches: false,
      addEventListener: () => {},
      removeEventListener: () => {},
    }),
  });
});

import { useAppStore } from "../stores";
import { workspaceFilePathComparisonKey } from "../lib/workspace-path";
import { useFocusTrap } from "../hooks/useFocusTrap";
import { TreeNode } from "./FileTreeNode";

const originalOpenEditorFile = useAppStore.getState().openEditorFile;

afterEach(() => {
  cleanup();
  useAppStore.setState({ openEditorFile: originalOpenEditorFile });
});

describe("TreeNode", () => {
  it("reports explicit navigation even when reopening the active file", () => {
    const openEditorFile = vi.fn();
    const onNavigate = vi.fn();
    useAppStore.setState({ openEditorFile });

    render(
      <TreeNode
        node={{ name: "app.ts", path: "app.ts", is_dir: false }}
        depth={0}
        gitMap={new Map()}
        loadingPaths={new Set()}
        expandedPaths={new Set()}
        query=""
        workingDirectory="C:\\Desktop\\MiniCode"
        activeEditorPath="app.ts"
        density="compact"
        onToggleExpanded={vi.fn()}
        onContextMenu={vi.fn()}
        onNavigate={onNavigate}
      />,
    );

    fireEvent.click(screen.getByRole("treeitem"));

    expect(openEditorFile).toHaveBeenCalledWith("app.ts", "app.ts", { exact: true, preview: true, preserveFocus: true });
    expect(onNavigate).toHaveBeenCalledTimes(1);
  });

  it("VSSTYLE-EXPLORER-DENSITY: aligns file-nesting indent guide to the 16 + depth * 8 rhythm used by directory guides", () => {
    const depth = 3;
    const { container } = render(
      <TreeNode
        node={{ name: "package.json", path: "a/b/c/package.json", is_dir: false }}
        depth={depth}
        gitMap={new Map()}
        loadingPaths={new Set()}
        expandedPaths={new Set(["a/b/c/package.json"])}
        query=""
        workingDirectory="/workspace"
        activeEditorPath={null}
        density="compact"
        onToggleExpanded={vi.fn()}
        onContextMenu={vi.fn()}
        fileNesting
        nestedChildren={[{ name: "package-lock.json", path: "a/b/c/package-lock.json", is_dir: false }]}
      />,
    );

    const guide = Array.from(container.querySelectorAll<HTMLSpanElement>("span")).find(
      (el) => el.style.position === "absolute" && el.style.width === "1px",
    );
    expect(guide).toBeTruthy();
    expect(guide?.style.left).toBe(`${16 + depth * 8}px`);
    expect(guide?.style.left).toBe("40px");
  });

  it("W10SELF-10: prewarms desktop native drag icon via fsPrepareDrag on file pointerDown", () => {
    const prepareDrag = vi.fn(async () => true);
    window.__MINICODE_RUNTIME__ = {
      desktop: {
        platformInfo: { isDesktop: true, platform: "darwin", arch: "arm64" },
        fs: { prepareDrag },
      } as unknown as NonNullable<Window["__MINICODE_RUNTIME__"]>["desktop"],
    };
    try {
      render(
        <TreeNode
          node={{ name: "main.ts", path: "src/main.ts", is_dir: false }}
          depth={1}
          gitMap={new Map()}
          loadingPaths={new Set()}
          expandedPaths={new Set()}
          query=""
          workingDirectory="/Users/dev/project"
          activeEditorPath={null}
          density="compact"
          onToggleExpanded={vi.fn()}
          onContextMenu={vi.fn()}
        />,
      );
      fireEvent.pointerDown(screen.getByRole("treeitem"));
      expect(prepareDrag).toHaveBeenCalledWith("/Users/dev/project/src/main.ts");
    } finally {
      window.__MINICODE_RUNTIME__ = undefined;
    }
  });

  it("W10VSC-03 / W10ICO-01: renders monochrome 16px SVG folder icon instead of colorful material-icon-theme img", () => {
    const { container, rerender } = render(
      <TreeNode
        node={{ name: "components", path: "src/components", is_dir: true }}
        depth={1}
        gitMap={new Map()}
        loadingPaths={new Set()}
        expandedPaths={new Set()}
        query=""
        workingDirectory="/workspace"
        activeEditorPath={null}
        density="compact"
        onToggleExpanded={vi.fn()}
        onContextMenu={vi.fn()}
      />,
    );
    expect(container.querySelector("img")).toBeNull();
    const closedSvg = container.querySelector<SVGSVGElement>('svg[data-folder-state="closed"]');
    expect(closedSvg).toBeTruthy();
    expect(closedSvg?.getAttribute("width")).toBe("16");

    rerender(
      <TreeNode
        node={{ name: "components", path: "src/components", is_dir: true }}
        depth={1}
        gitMap={new Map()}
        loadingPaths={new Set()}
        expandedPaths={new Set(["src/components"])}
        query=""
        workingDirectory="/workspace"
        activeEditorPath={null}
        density="compact"
        onToggleExpanded={vi.fn()}
        onContextMenu={vi.fn()}
      />,
    );
    expect(container.querySelector("img")).toBeNull();
    expect(container.querySelector('svg[data-folder-state="open"]')).toBeTruthy();
  });

  it("TREE-09: passes full compacted chainPaths when collapsing via click or ArrowLeft", () => {
    const onToggleExpanded = vi.fn();
    const chainNode = {
      name: "a",
      path: "a",
      is_dir: true,
      children: [
        {
          name: "b",
          path: "a/b",
          is_dir: true,
          children: [
            {
              name: "c",
              path: "a/b/c",
              is_dir: true,
              children: [{ name: "file.ts", path: "a/b/c/file.ts", is_dir: false }],
            },
          ],
        },
      ],
    };

    render(
      <TreeNode
        node={chainNode}
        depth={0}
        gitMap={new Map()}
        loadingPaths={new Set()}
        expandedPaths={new Set(["a", "a/b"])}
        query=""
        workingDirectory="/workspace"
        activeEditorPath={null}
        density="compact"
        compactFolders
        onToggleExpanded={onToggleExpanded}
        onContextMenu={vi.fn()}
      />,
    );

    const compactedItem = screen.getByRole("treeitem", { name: /a\/b\/c/ });
    expect(compactedItem.getAttribute("aria-expanded")).toBe("true");

    fireEvent.click(compactedItem);
    expect(onToggleExpanded).toHaveBeenNthCalledWith(1, "a/b/c", false, ["a", "a/b", "a/b/c"]);

    fireEvent.keyDown(compactedItem, { key: "ArrowLeft" });
    expect(onToggleExpanded).toHaveBeenNthCalledWith(2, "a/b/c", false, ["a", "a/b", "a/b/c"]);
  });

  it("W8ED-16: renders borderless 'R' badge for renamed files and shows bubbled folder dot only while collapsed", () => {
    const movedKey = workspaceFilePathComparisonKey("src/moved.ts", "/workspace");
    const srcKey = workspaceFilePathComparisonKey("src", "/workspace");
    const { container, rerender } = render(
      <>
        <TreeNode
          node={{ name: "moved.ts", path: "src/moved.ts", is_dir: false }}
          depth={1}
          gitMap={new Map([[movedKey, "renamed"]])}
          loadingPaths={new Set()}
          expandedPaths={new Set()}
          query=""
          workingDirectory="/workspace"
          activeEditorPath={null}
          density="compact"
          onToggleExpanded={vi.fn()}
          onContextMenu={vi.fn()}
        />
        <TreeNode
          node={{ name: "src", path: "src", is_dir: true, children: [] }}
          depth={0}
          gitMap={new Map()}
          folderGitMap={new Map([[srcKey, "modified"]])}
          loadingPaths={new Set()}
          expandedPaths={new Set()}
          query=""
          workingDirectory="/workspace"
          activeEditorPath={null}
          density="compact"
          onToggleExpanded={vi.fn()}
          onContextMenu={vi.fn()}
        />
      </>,
    );
    expect(screen.getByText("R")).toBeTruthy();
    expect(container.querySelector(".file-tree-folder-git-dot")).toBeTruthy();

    rerender(
      <TreeNode
        node={{ name: "src", path: "src", is_dir: true, children: [] }}
        depth={0}
        gitMap={new Map()}
        folderGitMap={new Map([[srcKey, "modified"]])}
        loadingPaths={new Set()}
        expandedPaths={new Set(["src"])}
        query=""
        workingDirectory="/workspace"
        activeEditorPath={null}
        density="compact"
        onToggleExpanded={vi.fn()}
        onContextMenu={vi.fn()}
      />,
    );
    expect(container.querySelector(".file-tree-folder-git-dot")).toBeNull();
  });

  it("guards inline rename IME/defaultPrevented Escape and Enter and respects active focus traps", () => {
    const onCancelInlineRename = vi.fn();
    const onCommitInlineRename = vi.fn(async () => true);
    const parentKeyDown = vi.fn();
    function TrapOverlay() {
      const ref = useFocusTrap<HTMLDivElement>(true);
      return (
        <div ref={ref} role="dialog" aria-modal="true" aria-label="Trap">
          <button type="button">Trap action</button>
        </div>
      );
    }

    const { rerender } = render(
      <div onKeyDown={parentKeyDown}>
        <TreeNode
          node={{ name: "app.ts", path: "src/app.ts", is_dir: false }}
          depth={0}
          gitMap={new Map()}
          loadingPaths={new Set()}
          expandedPaths={new Set()}
          query=""
          workingDirectory="/workspace"
          activeEditorPath={null}
          density="compact"
          renamingPath="src/app.ts"
          onToggleExpanded={vi.fn()}
          onContextMenu={vi.fn()}
          onCancelInlineRename={onCancelInlineRename}
          onCommitInlineRename={onCommitInlineRename}
        />
      </div>,
    );

    const input = screen.getByRole("textbox", { name: "重命名" });
    fireEvent.keyDown(input, { key: "Escape", isComposing: true });
    fireEvent.keyDown(input, { key: "Escape", keyCode: 229 });
    fireEvent.keyDown(input, { key: "Enter", keyCode: 229 });
    fireEvent.keyDown(input, { key: "Process" });
    expect(onCancelInlineRename).not.toHaveBeenCalled();
    expect(onCommitInlineRename).not.toHaveBeenCalled();
    expect(parentKeyDown).not.toHaveBeenCalled();

    const prevented = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    prevented.preventDefault();
    input.dispatchEvent(prevented);
    expect(onCancelInlineRename).not.toHaveBeenCalled();

    // When a focus trap is active, Escape cancels rename without stealing focus from the trap
    rerender(
      <div onKeyDown={parentKeyDown}>
        <TreeNode
          node={{ name: "app.ts", path: "src/app.ts", is_dir: false }}
          depth={0}
          gitMap={new Map()}
          loadingPaths={new Set()}
          expandedPaths={new Set()}
          query=""
          workingDirectory="/workspace"
          activeEditorPath={null}
          density="compact"
          renamingPath="src/app.ts"
          onToggleExpanded={vi.fn()}
          onContextMenu={vi.fn()}
          onCancelInlineRename={onCancelInlineRename}
          onCommitInlineRename={onCommitInlineRename}
        />
        <TrapOverlay />
      </div>,
    );
    const trapBtn = screen.getByRole("button", { name: "Trap action" });
    trapBtn.focus();
    fireEvent.keyDown(screen.getByRole("textbox", { name: "重命名" }), { key: "Escape" });
    expect(onCancelInlineRename).toHaveBeenCalledTimes(1);
    expect(document.activeElement).toBe(trapBtn);
  });

  it("guards treeitem handleKeyDown against IME composition and defaultPrevented and stops composing Escape propagation", () => {
    const openEditorFile = vi.fn();
    const onStartInlineRename = vi.fn();
    const onToggleExpanded = vi.fn();
    const parentKeyDown = vi.fn();
    useAppStore.setState({ openEditorFile });

    const { rerender } = render(
      <div onKeyDown={parentKeyDown}>
        <TreeNode
          node={{ name: "app.ts", path: "src/app.ts", is_dir: false }}
          depth={0}
          gitMap={new Map()}
          loadingPaths={new Set()}
          expandedPaths={new Set()}
          query=""
          workingDirectory="/workspace"
          activeEditorPath={null}
          density="compact"
          onToggleExpanded={onToggleExpanded}
          onContextMenu={vi.fn()}
          onStartInlineRename={onStartInlineRename}
        />
      </div>,
    );

    const fileRow = screen.getByRole("treeitem", { name: "app.ts" });

    // Composing Escape stops propagation
    fireEvent.keyDown(fileRow, { key: "Escape", isComposing: true });
    fireEvent.keyDown(fileRow, { key: "Escape", keyCode: 229 });
    expect(parentKeyDown).not.toHaveBeenCalled();

    // Composing F2 / Enter / Space / Process do not trigger rename or open
    fireEvent.keyDown(fileRow, { key: "F2", isComposing: true });
    fireEvent.keyDown(fileRow, { key: "F2", keyCode: 229 });
    fireEvent.keyDown(fileRow, { key: "Enter", isComposing: true });
    fireEvent.keyDown(fileRow, { key: " ", keyCode: 229 });
    fireEvent.keyDown(fileRow, { key: "Process" });
    expect(onStartInlineRename).not.toHaveBeenCalled();
    expect(openEditorFile).not.toHaveBeenCalled();

    // defaultPrevented F2 / Enter / Space do not trigger rename or open
    for (const key of ["F2", "Enter", " "]) {
      const ev = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true });
      ev.preventDefault();
      fileRow.dispatchEvent(ev);
    }
    expect(onStartInlineRename).not.toHaveBeenCalled();
    expect(openEditorFile).not.toHaveBeenCalled();

    // Normal F2 and Enter still work
    fireEvent.keyDown(fileRow, { key: "F2" });
    expect(onStartInlineRename).toHaveBeenCalledWith("src/app.ts");
    fireEvent.keyDown(fileRow, { key: "Enter" });
    expect(openEditorFile).toHaveBeenCalledTimes(1);

    // Directory ArrowRight / ArrowLeft respect IME composition and defaultPrevented
    rerender(
      <div onKeyDown={parentKeyDown}>
        <TreeNode
          node={{ name: "dir", path: "src/dir", is_dir: true, children: [] }}
          depth={0}
          gitMap={new Map()}
          loadingPaths={new Set()}
          expandedPaths={new Set()}
          query=""
          workingDirectory="/workspace"
          activeEditorPath={null}
          density="compact"
          onToggleExpanded={onToggleExpanded}
          onContextMenu={vi.fn()}
          onStartInlineRename={onStartInlineRename}
        />
      </div>,
    );
    const dirRow = screen.getByRole("treeitem", { name: "dir" });
    fireEvent.keyDown(dirRow, { key: "ArrowRight", isComposing: true });
    fireEvent.keyDown(dirRow, { key: "ArrowRight", keyCode: 229 });
    const preventedArrowRight = new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true, cancelable: true });
    preventedArrowRight.preventDefault();
    dirRow.dispatchEvent(preventedArrowRight);
    expect(onToggleExpanded).not.toHaveBeenCalled();

    fireEvent.keyDown(dirRow, { key: "ArrowRight" });
    expect(onToggleExpanded).toHaveBeenCalledWith("src/dir", true);
  });

  it("guards mount auto-focus, empty Enter cancel, and async rename failure when a focus trap is active", async () => {
    const rafQueue: FrameRequestCallback[] = [];
    const rafSpy = vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
      rafQueue.push(cb);
      return rafQueue.length;
    });
    const cancelRafSpy = vi.spyOn(window, "cancelAnimationFrame").mockImplementation(() => {});
    const flushRaf = () => {
      act(() => {
        for (const cb of rafQueue.splice(0)) cb(0);
      });
    };

    const deferred = <T,>() => {
      let resolve!: (value: T) => void;
      const promise = new Promise<T>((r) => { resolve = r; });
      return { promise, resolve };
    };

    function TrapOverlay() {
      const ref = useFocusTrap(true);
      return (
        <div ref={ref} tabIndex={-1}>
          <button type="button">Trap action</button>
        </div>
      );
    }

    const onCancelInlineRename = vi.fn();
    const onCommitInlineRename = vi.fn<() => Promise<boolean>>();

    try {
      // 1. Mount auto-focus rAF yields to active focus trap
      const view = render(
        <>
          <TreeNode
            node={{ name: "app.ts", path: "src/app.ts", is_dir: false }}
            depth={0}
            gitMap={new Map()}
            loadingPaths={new Set()}
            expandedPaths={new Set()}
            query=""
            workingDirectory="/workspace"
            activeEditorPath={null}
            density="compact"
            renamingPath="src/app.ts"
            onToggleExpanded={vi.fn()}
            onContextMenu={vi.fn()}
            onCancelInlineRename={onCancelInlineRename}
            onCommitInlineRename={onCommitInlineRename}
          />
          <TrapOverlay />
        </>,
      );
      const trapBtn = screen.getByRole("button", { name: "Trap action" });
      trapBtn.focus();
      const renameInput = screen.getByRole("textbox", { name: "重命名" }) as HTMLInputElement;
      flushRaf();
      expect(document.activeElement).toBe(trapBtn);
      expect(document.activeElement).not.toBe(renameInput);

      // 2. Empty/unchanged Enter cancel does not steal focus from active trap
      fireEvent.change(renameInput, { target: { value: "   " } });
      fireEvent.keyDown(renameInput, { key: "Enter" });
      expect(onCancelInlineRename).toHaveBeenCalledTimes(1);
      expect(document.activeElement).toBe(trapBtn);

      // 3. Async rename failure does not steal focus from active trap
      const failRename = deferred<boolean>();
      onCommitInlineRename.mockReturnValueOnce(failRename.promise);
      fireEvent.change(renameInput, { target: { value: "next.ts" } });
      fireEvent.keyDown(renameInput, { key: "Enter" });
      expect(onCommitInlineRename).toHaveBeenCalledWith("src/app.ts", "next.ts");
      await act(async () => {
        failRename.resolve(false);
        await failRename.promise;
      });
      expect(document.activeElement).toBe(trapBtn);
      expect(document.activeElement).not.toBe(renameInput);

      // 4. Without an active focus trap, mount auto-focus focuses & selects, empty Enter returns focus to row, and async failure refocuses input
      rafQueue.length = 0;
      view.rerender(
        <TreeNode
          node={{ name: "app.ts", path: "src/app.ts", is_dir: false }}
          depth={0}
          gitMap={new Map()}
          loadingPaths={new Set()}
          expandedPaths={new Set()}
          query=""
          workingDirectory="/workspace"
          activeEditorPath={null}
          density="compact"
          renamingPath={null}
          onToggleExpanded={vi.fn()}
          onContextMenu={vi.fn()}
          onCancelInlineRename={onCancelInlineRename}
          onCommitInlineRename={onCommitInlineRename}
        />,
      );
      view.rerender(
        <TreeNode
          node={{ name: "app.ts", path: "src/app.ts", is_dir: false }}
          depth={0}
          gitMap={new Map()}
          loadingPaths={new Set()}
          expandedPaths={new Set()}
          query=""
          workingDirectory="/workspace"
          activeEditorPath={null}
          density="compact"
          renamingPath="src/app.ts"
          onToggleExpanded={vi.fn()}
          onContextMenu={vi.fn()}
          onCancelInlineRename={onCancelInlineRename}
          onCommitInlineRename={onCommitInlineRename}
        />,
      );
      const row = screen.getByRole("treeitem");
      const activeRenameInput = screen.getByRole("textbox", { name: "重命名" }) as HTMLInputElement;
      flushRaf();
      expect(document.activeElement).toBe(activeRenameInput);
      expect(activeRenameInput.selectionStart).toBe(0);
      expect(activeRenameInput.selectionEnd).toBe(3);
      onCancelInlineRename.mockClear();
      fireEvent.change(activeRenameInput, { target: { value: "app.ts" } });
      fireEvent.keyDown(activeRenameInput, { key: "Enter" });
      expect(onCancelInlineRename).toHaveBeenCalledTimes(1);
      expect(document.activeElement).toBe(row);

      onCommitInlineRename.mockResolvedValueOnce(false);
      fireEvent.change(activeRenameInput, { target: { value: "fail.ts" } });
      fireEvent.keyDown(activeRenameInput, { key: "Enter" });
      await waitFor(() => expect(document.activeElement).toBe(activeRenameInput));
    } finally {
      rafSpy.mockRestore();
      cancelRafSpy.mockRestore();
    }
  });

  it("does not double-invoke onCancelInlineRename when Escape returns focus to the tree row and fires synchronous blur", () => {
    const onCancelInlineRename = vi.fn();
    render(
      <TreeNode
        node={{ name: "app.ts", path: "src/app.ts", is_dir: false }}
        depth={0}
        gitMap={new Map()}
        loadingPaths={new Set()}
        expandedPaths={new Set()}
        query=""
        workingDirectory="/workspace"
        activeEditorPath={null}
        density="compact"
        renamingPath="src/app.ts"
        onToggleExpanded={vi.fn()}
        onContextMenu={vi.fn()}
        onCancelInlineRename={onCancelInlineRename}
      />,
    );

    const row = screen.getByRole("treeitem");
    const input = screen.getByRole("textbox", { name: "重命名" }) as HTMLInputElement;
    input.focus();
    expect(document.activeElement).toBe(input);

    // onCancelInlineRename is a spy that does NOT unmount the input, so focusing
    // treeRow fires a synchronous blur event on the input.
    fireEvent.keyDown(input, { key: "Escape" });
    expect(document.activeElement).toBe(row);
    expect(onCancelInlineRename).toHaveBeenCalledTimes(1);

    // Subsequent unrelated blur when focus genuinely leaves the input still cancels.
    input.focus();
    input.blur();
    expect(onCancelInlineRename).toHaveBeenCalledTimes(2);
  });

  it("restores submittingRenameRef when treeRow.focus() throws during empty/unchanged Enter cancel", () => {
    const onCancelInlineRename = vi.fn();
    render(
      <TreeNode
        node={{ name: "app.ts", path: "src/app.ts", is_dir: false }}
        depth={0}
        gitMap={new Map()}
        loadingPaths={new Set()}
        expandedPaths={new Set()}
        query=""
        workingDirectory="/workspace"
        activeEditorPath={null}
        density="compact"
        renamingPath="src/app.ts"
        onToggleExpanded={vi.fn()}
        onContextMenu={vi.fn()}
        onCancelInlineRename={onCancelInlineRename}
      />,
    );

    const row = screen.getByRole("treeitem");
    const input = screen.getByRole("textbox", { name: "重命名" }) as HTMLInputElement;
    input.focus();

    // Unchanged Enter without throw does not double-invoke onCancelInlineRename on sync blur
    fireEvent.change(input, { target: { value: "app.ts" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(document.activeElement).toBe(row);
    expect(onCancelInlineRename).toHaveBeenCalledTimes(1);

    // Empty Enter when row.focus() throws must still restore submittingRenameRef via finally
    onCancelInlineRename.mockClear();
    input.focus();
    const focusSpy = vi.spyOn(row, "focus").mockImplementationOnce(() => {
      throw new Error("focus failed");
    });
    try {
      fireEvent.change(input, { target: { value: "   " } });
      const enterEvent = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });
      const uncaughtErrors: unknown[] = [];
      const onError = (ev: ErrorEvent) => {
        uncaughtErrors.push(ev.error);
        ev.preventDefault();
      };
      window.addEventListener("error", onError);
      try {
        input.dispatchEvent(enterEvent);
      } finally {
        window.removeEventListener("error", onError);
      }
      expect(focusSpy).toHaveBeenCalledTimes(1);
      expect(uncaughtErrors.length).toBeGreaterThanOrEqual(1);
      expect(uncaughtErrors.every((err) => err instanceof Error && err.message === "focus failed")).toBe(true);
      expect(onCancelInlineRename).toHaveBeenCalledTimes(1);

      // Because finally restored submittingRenameRef to false, subsequent blur and Enter still work
      input.blur();
      expect(onCancelInlineRename).toHaveBeenCalledTimes(2);
      input.focus();
      fireEvent.keyDown(input, { key: "Enter" });
      expect(onCancelInlineRename).toHaveBeenCalledTimes(3);
      expect(document.activeElement).toBe(row);
    } finally {
      focusSpy.mockRestore();
    }
  });

  it("does not refocus rename input when async Enter rename fails after unmount, Escape cancel, or renamingPath change", async () => {
    const deferred = <T,>() => {
      let resolve!: (value: T) => void;
      const promise = new Promise<T>((r) => { resolve = r; });
      return { promise, resolve };
    };

    // 1. Unmounted while async rename is in flight
    const unmountFail = deferred<boolean>();
    const onCommitUnmount = vi.fn(() => unmountFail.promise);
    const view1 = render(
      <TreeNode
        node={{ name: "app.ts", path: "src/app.ts", is_dir: false }}
        depth={0}
        gitMap={new Map()}
        loadingPaths={new Set()}
        expandedPaths={new Set()}
        query=""
        workingDirectory="/workspace"
        activeEditorPath={null}
        density="compact"
        renamingPath="src/app.ts"
        onToggleExpanded={vi.fn()}
        onContextMenu={vi.fn()}
        onCommitInlineRename={onCommitUnmount}
      />,
    );
    const input1 = screen.getByRole("textbox", { name: "重命名" }) as HTMLInputElement;
    const focusSpy1 = vi.spyOn(input1, "focus");
    fireEvent.change(input1, { target: { value: "renamed.ts" } });
    fireEvent.keyDown(input1, { key: "Enter" });
    expect(onCommitUnmount).toHaveBeenCalledWith("src/app.ts", "renamed.ts");
    view1.unmount();
    focusSpy1.mockClear();
    await act(async () => {
      unmountFail.resolve(false);
      await unmountFail.promise;
    });
    expect(focusSpy1).not.toHaveBeenCalled();

    // 2. Cancelled via Escape while async rename is in flight (even if parent keeps input mounted)
    const cancelFail = deferred<boolean>();
    const secondCommit = deferred<boolean>();
    const onCancelInlineRename = vi.fn();
    const onCommitCancel = vi.fn()
      .mockReturnValueOnce(cancelFail.promise)
      .mockReturnValueOnce(secondCommit.promise);
    const view2 = render(
      <TreeNode
        node={{ name: "app.ts", path: "src/app.ts", is_dir: false }}
        depth={0}
        gitMap={new Map()}
        loadingPaths={new Set()}
        expandedPaths={new Set()}
        query=""
        workingDirectory="/workspace"
        activeEditorPath={null}
        density="compact"
        renamingPath="src/app.ts"
        onToggleExpanded={vi.fn()}
        onContextMenu={vi.fn()}
        onCancelInlineRename={onCancelInlineRename}
        onCommitInlineRename={onCommitCancel}
      />,
    );
    const row2 = screen.getByRole("treeitem");
    const input2 = screen.getByRole("textbox", { name: "重命名" }) as HTMLInputElement;
    input2.focus();
    fireEvent.change(input2, { target: { value: "first.ts" } });
    fireEvent.keyDown(input2, { key: "Enter" });
    expect(onCommitCancel).toHaveBeenNthCalledWith(1, "src/app.ts", "first.ts");

    fireEvent.keyDown(input2, { key: "Escape" });
    expect(onCancelInlineRename).toHaveBeenCalledTimes(1);
    expect(document.activeElement).toBe(row2);

    // Start a second Enter commit before the cancelled first commit settles.
    input2.focus();
    fireEvent.change(input2, { target: { value: "second.ts" } });
    fireEvent.keyDown(input2, { key: "Enter" });
    expect(onCommitCancel).toHaveBeenNthCalledWith(2, "src/app.ts", "second.ts");
    row2.focus();

    await act(async () => {
      cancelFail.resolve(false);
      await cancelFail.promise;
    });
    expect(document.activeElement).toBe(row2);
    expect(document.activeElement).not.toBe(input2);

    // Stale first commit's finally block must not have unlocked submittingRenameRef.
    fireEvent.keyDown(input2, { key: "Enter" });
    expect(onCommitCancel).toHaveBeenCalledTimes(2);
    await act(async () => {
      secondCommit.resolve(true);
      await secondCommit.promise;
    });

    // 3. Stale attempt from a previous rename session must not refocus or unlock a new session
    const staleFail = deferred<boolean>();
    const onCommitStale = vi.fn(() => staleFail.promise);
    view2.rerender(
      <TreeNode
        node={{ name: "app.ts", path: "src/app.ts", is_dir: false }}
        depth={0}
        gitMap={new Map()}
        loadingPaths={new Set()}
        expandedPaths={new Set()}
        query=""
        workingDirectory="/workspace"
        activeEditorPath={null}
        density="compact"
        renamingPath="src/app.ts"
        onToggleExpanded={vi.fn()}
        onContextMenu={vi.fn()}
        onCancelInlineRename={onCancelInlineRename}
        onCommitInlineRename={onCommitStale}
      />,
    );
    const input3 = screen.getByRole("textbox", { name: "重命名" }) as HTMLInputElement;
    input3.focus();
    fireEvent.change(input3, { target: { value: "stale.ts" } });
    fireEvent.keyDown(input3, { key: "Enter" });
    expect(onCommitStale).toHaveBeenCalledWith("src/app.ts", "stale.ts");

    // Parent closes and re-opens rename before staleFail resolves
    view2.rerender(
      <TreeNode
        node={{ name: "app.ts", path: "src/app.ts", is_dir: false }}
        depth={0}
        gitMap={new Map()}
        loadingPaths={new Set()}
        expandedPaths={new Set()}
        query=""
        workingDirectory="/workspace"
        activeEditorPath={null}
        density="compact"
        renamingPath={null}
        onToggleExpanded={vi.fn()}
        onContextMenu={vi.fn()}
        onCancelInlineRename={onCancelInlineRename}
        onCommitInlineRename={onCommitStale}
      />,
    );
    const freshCommit = deferred<boolean>();
    const onCommitFresh = vi.fn(() => freshCommit.promise);
    view2.rerender(
      <TreeNode
        node={{ name: "app.ts", path: "src/app.ts", is_dir: false }}
        depth={0}
        gitMap={new Map()}
        loadingPaths={new Set()}
        expandedPaths={new Set()}
        query=""
        workingDirectory="/workspace"
        activeEditorPath={null}
        density="compact"
        renamingPath="src/app.ts"
        onToggleExpanded={vi.fn()}
        onContextMenu={vi.fn()}
        onCancelInlineRename={onCancelInlineRename}
        onCommitInlineRename={onCommitFresh}
      />,
    );
    const rowNew = screen.getByRole("treeitem");
    const inputNew = screen.getByRole("textbox", { name: "重命名" }) as HTMLInputElement;
    rowNew.focus();
    await act(async () => {
      staleFail.resolve(false);
      await staleFail.promise;
    });
    expect(document.activeElement).toBe(rowNew);
    expect(document.activeElement).not.toBe(inputNew);

    // 4. Active focus trap opened while async rename is pending still blocks refocus on failure
    function TrapOverlay() {
      const ref = useFocusTrap(true);
      return (
        <div ref={ref} tabIndex={-1}>
          <button type="button">Trap button</button>
        </div>
      );
    }
    inputNew.focus();
    fireEvent.change(inputNew, { target: { value: "fresh.ts" } });
    fireEvent.keyDown(inputNew, { key: "Enter" });
    expect(onCommitFresh).toHaveBeenCalledWith("src/app.ts", "fresh.ts");

    const trap = render(<TrapOverlay />);
    const trapBtn = screen.getByRole("button", { name: "Trap button" });
    trapBtn.focus();
    await act(async () => {
      freshCommit.resolve(false);
      await freshCommit.promise;
    });
    expect(document.activeElement).toBe(trapBtn);
    trap.unmount();
    view2.unmount();
  });

  it("cancels without stealing focus when user blurs away during an in-flight async rename that fails or rejects, while preserving refocus on window blur", async () => {
    const deferred = <T,>() => {
      let resolve!: (value: T) => void;
      let reject!: (err: Error) => void;
      const promise = new Promise<T>((res, rej) => {
        resolve = res;
        reject = rej;
      });
      return { promise, resolve, reject };
    };

    const outsideBtn = document.createElement("button");
    outsideBtn.textContent = "Editor area";
    document.body.appendChild(outsideBtn);

    try {
      // 1. Real blur to external control during in-flight rename -> no mid-flight cancel;
      //    when rename returns false, calls onCancelInlineRename(path) and does NOT steal focus.
      const commit1 = deferred<boolean>();
      const onCancel = vi.fn();
      const onCommit = vi.fn(() => commit1.promise);
      const view = render(
        <TreeNode
          node={{ name: "app.ts", path: "src/app.ts", is_dir: false }}
          depth={0}
          gitMap={new Map()}
          loadingPaths={new Set()}
          expandedPaths={new Set()}
          query=""
          workingDirectory="/workspace"
          activeEditorPath={null}
          density="compact"
          renamingPath="src/app.ts"
          onToggleExpanded={vi.fn()}
          onContextMenu={vi.fn()}
          onCancelInlineRename={onCancel}
          onCommitInlineRename={onCommit}
        />,
      );
      const input = screen.getByRole("textbox", { name: "重命名" }) as HTMLInputElement;
      input.focus();
      fireEvent.change(input, { target: { value: "moved.ts" } });
      fireEvent.keyDown(input, { key: "Enter" });
      expect(onCommit).toHaveBeenCalledWith("src/app.ts", "moved.ts");

      // User clicks into editor while RPC is still in flight
      outsideBtn.focus();
      fireEvent.blur(input, { relatedTarget: outsideBtn });
      expect(onCancel).not.toHaveBeenCalled();

      await act(async () => {
        commit1.resolve(false);
        await commit1.promise;
      });
      expect(document.activeElement).toBe(outsideBtn);
      expect(onCancel).toHaveBeenCalledTimes(1);
      expect(onCancel).toHaveBeenCalledWith("src/app.ts");

      // 2. Rejected async rename after genuine blur -> caught cleanly, no focus theft, cancels rename
      onCancel.mockClear();
      const commit2 = deferred<boolean>();
      onCommit.mockReturnValueOnce(commit2.promise);
      input.focus();
      fireEvent.change(input, { target: { value: "err.ts" } });
      fireEvent.keyDown(input, { key: "Enter" });
      outsideBtn.focus();
      fireEvent.blur(input, { relatedTarget: outsideBtn });
      await act(async () => {
        commit2.reject(new Error("EACCES"));
        await commit2.promise.catch(() => {});
      });
      expect(document.activeElement).toBe(outsideBtn);
      expect(onCancel).toHaveBeenCalledTimes(1);
      expect(onCancel).toHaveBeenCalledWith("src/app.ts");

      // 3. Window-level blur (relatedTarget=null while activeElement stays on input) does NOT cancel or block refocus
      onCancel.mockClear();
      const commit3 = deferred<boolean>();
      onCommit.mockReturnValueOnce(commit3.promise);
      input.focus();
      expect(document.activeElement).toBe(input);
      fireEvent.change(input, { target: { value: "winblur.ts" } });
      fireEvent.keyDown(input, { key: "Enter" });
      fireEvent.blur(input, { relatedTarget: null });
      await act(async () => {
        commit3.resolve(false);
        await commit3.promise;
      });
      expect(onCancel).not.toHaveBeenCalled();
      expect(document.activeElement).toBe(input);

      view.unmount();
    } finally {
      outsideBtn.remove();
    }
  });

  it("cycles F2 rename selection stem -> full name -> extension -> stem matching VS Code explorerViewer.ts", async () => {
    const onCancel = vi.fn();
    const renderNode = (name: string, isDir: boolean, renamingPath: string | null) => (
      <TreeNode
        node={{ name, path: `src/${name}`, is_dir: isDir }}
        depth={0}
        gitMap={new Map()}
        loadingPaths={new Set()}
        expandedPaths={new Set()}
        query=""
        workingDirectory="/workspace"
        activeEditorPath={null}
        density="compact"
        renamingPath={renamingPath}
        onToggleExpanded={vi.fn()}
        onContextMenu={vi.fn()}
        onCancelInlineRename={onCancel}
      />
    );

    // 1. Multi-dot file cycles stem -> full -> extension -> stem -> full, ignores modified/composing F2,
    //    and uses live edited input value.
    const view = render(renderNode("example.spec.ts", false, "src/example.spec.ts"));
    const input = screen.getByRole("textbox", { name: "重命名" }) as HTMLInputElement;
    await waitFor(() => {
      expect(input.selectionStart).toBe(0);
      expect(input.selectionEnd).toBe(12);
    });

    // Shift+F2 / Ctrl+F2 / IME-composing F2 must not cycle selection.
    fireEvent.keyDown(input, { key: "F2", shiftKey: true });
    expect([input.selectionStart, input.selectionEnd]).toEqual([0, 12]);
    fireEvent.keyDown(input, { key: "F2", ctrlKey: true });
    expect([input.selectionStart, input.selectionEnd]).toEqual([0, 12]);
    fireEvent.keyDown(input, { key: "F2", isComposing: true });
    expect([input.selectionStart, input.selectionEnd]).toEqual([0, 12]);

    // prefix -> all (0..15)
    fireEvent.keyDown(input, { key: "F2" });
    expect([input.selectionStart, input.selectionEnd]).toEqual([0, 15]);
    // all -> suffix (13..15: "ts")
    fireEvent.keyDown(input, { key: "F2" });
    expect([input.selectionStart, input.selectionEnd]).toEqual([13, 15]);
    // suffix -> prefix (0..12: "example.spec")
    fireEvent.keyDown(input, { key: "F2" });
    expect([input.selectionStart, input.selectionEnd]).toEqual([0, 12]);
    // Live edit uses current input value (next.mjs: dot at 4, length 8)
    fireEvent.change(input, { target: { value: "next.mjs" } });
    fireEvent.keyDown(input, { key: "F2" }); // prefix -> all
    expect([input.selectionStart, input.selectionEnd]).toEqual([0, 8]);
    fireEvent.keyDown(input, { key: "F2" }); // all -> suffix
    expect([input.selectionStart, input.selectionEnd]).toEqual([5, 8]);
    fireEvent.keyDown(input, { key: "F2" }); // suffix -> prefix
    expect([input.selectionStart, input.selectionEnd]).toEqual([0, 4]);

    // Restarting rename resets state back to "prefix" (first F2 selects all, not suffix).
    view.rerender(renderNode("example.spec.ts", false, null));
    view.rerender(renderNode("example.spec.ts", false, "src/example.spec.ts"));
    const reopened = screen.getByRole("textbox", { name: "重命名" }) as HTMLInputElement;
    await waitFor(() => expect([reopened.selectionStart, reopened.selectionEnd]).toEqual([0, 12]));
    fireEvent.keyDown(reopened, { key: "F2" });
    expect([reopened.selectionStart, reopened.selectionEnd]).toEqual([0, 15]);

    // 2. Dotfile matches VS Code fd90a6de (initial 0..len; F2 checks dotIndex !== -1).
    view.rerender(renderNode(".gitignore", false, "src/.gitignore"));
    const dotInput = screen.getByRole("textbox", { name: "重命名" }) as HTMLInputElement;
    await waitFor(() => expect([dotInput.selectionStart, dotInput.selectionEnd]).toEqual([0, 10]));
    fireEvent.keyDown(dotInput, { key: "F2" }); // prefix -> all (0..10)
    expect([dotInput.selectionStart, dotInput.selectionEnd]).toEqual([0, 10]);
    fireEvent.keyDown(dotInput, { key: "F2" }); // all -> suffix (1..10)
    expect([dotInput.selectionStart, dotInput.selectionEnd]).toEqual([1, 10]);
    fireEvent.keyDown(dotInput, { key: "F2" }); // suffix -> prefix (0..0)
    expect([dotInput.selectionStart, dotInput.selectionEnd]).toEqual([0, 0]);

    // 3. Extensionless file and directory are no-ops on F2.
    view.rerender(renderNode("Makefile", false, "src/Makefile"));
    const noExtInput = screen.getByRole("textbox", { name: "重命名" }) as HTMLInputElement;
    await waitFor(() => expect([noExtInput.selectionStart, noExtInput.selectionEnd]).toEqual([0, 8]));
    noExtInput.setSelectionRange(2, 5);
    fireEvent.keyDown(noExtInput, { key: "F2" });
    expect([noExtInput.selectionStart, noExtInput.selectionEnd]).toEqual([2, 5]);

    view.rerender(renderNode("components.v2", true, "src/components.v2"));
    const dirInput = screen.getByRole("textbox", { name: "重命名" }) as HTMLInputElement;
    await waitFor(() => expect([dirInput.selectionStart, dirInput.selectionEnd]).toEqual([0, 13]));
    dirInput.setSelectionRange(1, 4);
    fireEvent.keyDown(dirInput, { key: "F2" });
    expect([dirInput.selectionStart, dirInput.selectionEnd]).toEqual([1, 4]);

    view.unmount();
  });
});
