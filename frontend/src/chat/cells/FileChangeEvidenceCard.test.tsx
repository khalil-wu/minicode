/* @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FileChangeEvidenceCard } from "./FileChangeEvidenceCard";
import { ProcessDetailReadingContext } from "../transcript-reading-state";
import { useAppStore } from "../../stores";
import type { openWorkspaceFileLink } from "../open-attachment-preview";

const { openWorkspacePreview, openWorkspaceLink } = vi.hoisted(() => {
  Object.defineProperty(globalThis, "matchMedia", { configurable: true, writable: true,
    value: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }) });
  return { openWorkspacePreview: vi.fn(() => true), openWorkspaceLink: vi.fn<typeof openWorkspaceFileLink>(() => true) };
});
vi.mock("../open-attachment-preview", () => ({
  openWorkspaceFilePreview: openWorkspacePreview, openWorkspaceFileLink: openWorkspaceLink,
}));
vi.mock("../../lib/monaco-colorize", () => ({ guessLanguageFromPath: () => "plaintext", useColorizedLines: () => null }));

const originalOpenEditorFile = useAppStore.getState().openEditorFile;
const originalClipboard = Object.getOwnPropertyDescriptor(navigator, "clipboard");
const patch = "--- a/src/feature.ts\n+++ b/src/feature.ts\n@@ -42,3 +42,3 @@\n first context\n-old value\n+new value\n last context\n\\ No newline at end of file";
const props = { path: "src/feature.ts", patch, stats: { plus: 1, minus: 1 }, workspaceRoot: "/project",
  conversationId: "file-owner", readingKey: "file:call-1:src/feature.ts" };

beforeEach(() => {
  openWorkspacePreview.mockClear();
  openWorkspaceLink.mockReset().mockImplementation((_target: unknown, _gesture?: unknown,
    onOpenInApp?: () => void, options?: { openInSidePanel?: boolean }) => {
    if (options?.openInSidePanel === false) onOpenInApp?.();
    return true;
  });
  useAppStore.setState({ workingDirectory: "/project", conversationId: "current-conversation", openEditorFile: originalOpenEditorFile });
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  if (originalClipboard) Object.defineProperty(navigator, "clipboard", originalClipboard);
  else Reflect.deleteProperty(navigator, "clipboard");
  useAppStore.setState({ workingDirectory: "", conversationId: null, openEditorFile: originalOpenEditorFile });
});

describe("FileChangeEvidenceCard", () => {
  it("opens a file in its actual workspace without adding or toggling a second disclosure", () => {
    const openEditorFile = vi.fn();
    const protectReading = vi.fn();
    const parentClick = vi.fn();
    useAppStore.setState({ openEditorFile });
    const { container } = render(<div onClick={parentClick}><ProcessDetailReadingContext.Provider value={protectReading}>
      <FileChangeEvidenceCard {...props} />
    </ProcessDetailReadingContext.Provider></div>);
    expect(container.querySelector(".activity-cell-change-card-header [aria-expanded]")).toBeNull();
    expect(container.querySelector(".activity-cell-change-card-header .mc-process-disclosure")).toBeNull();
    expect(container.querySelector(".activity-cell-change-card-title")?.textContent).toBe("feature.ts+1-1");
    expect(protectReading).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "打开 src/feature.ts" }));
    expect(openWorkspaceLink).toHaveBeenCalledExactlyOnceWith(
      { path: "src/feature.ts", name: "feature.ts", workspaceRoot: "/project", conversationId: "file-owner", line: 42 },
      undefined, expect.any(Function), { browserEnabled: false, openInSidePanel: false },
    );
    expect(openEditorFile).toHaveBeenCalledWith("src/feature.ts", "feature.ts", { line: 42 });
    expect(openWorkspacePreview).not.toHaveBeenCalled();
    expect(protectReading).toHaveBeenCalledTimes(1);
    expect(parentClick).not.toHaveBeenCalled();
    expect(container.querySelector(".inline-diff-render-scope")!.shadowRoot!.textContent).toContain("first context");
  });

  it("keeps an explicit historical conversation and workspace when the active workspace changes", () => {
    const openEditorFile = vi.fn();
    useAppStore.setState({ openEditorFile });
    render(<FileChangeEvidenceCard {...props} workspaceRoot="/historical/project" conversationId="historical-owner" />);
    useAppStore.setState({ workingDirectory: "/different/project", conversationId: "different-conversation" });
    fireEvent.click(screen.getByRole("button", { name: "打开 src/feature.ts" }));
    expect(openWorkspacePreview).toHaveBeenCalledWith({ path: "src/feature.ts", name: "feature.ts",
      workspaceRoot: "/historical/project", conversationId: "historical-owner", line: 42 });
    expect(openWorkspaceLink).toHaveBeenCalledWith(
      { path: "src/feature.ts", name: "feature.ts", workspaceRoot: "/historical/project", conversationId: "historical-owner", line: 42 },
      undefined, expect.any(Function), { browserEnabled: false, openInSidePanel: false },
    );
    expect(openEditorFile).not.toHaveBeenCalled();
  });

  it("keeps a projectless absolute file clickable with an empty workspace parameter", () => {
    const openEditorFile = vi.fn();
    useAppStore.setState({ workingDirectory: "", conversationId: "projectless-owner", openEditorFile });
    render(<FileChangeEvidenceCard {...props} path="/projectless/run/feature.ts"
      workspaceRoot="" conversationId="projectless-owner" />);
    fireEvent.click(screen.getByRole("button", { name: "打开 /projectless/run/feature.ts" }));
    expect(openWorkspaceLink).toHaveBeenCalledExactlyOnceWith(
      { path: "/projectless/run/feature.ts", name: "feature.ts", workspaceRoot: "", conversationId: "projectless-owner", line: 42 },
      undefined, expect.any(Function), { browserEnabled: false, openInSidePanel: false },
    );
    expect(openEditorFile).toHaveBeenCalledWith("/projectless/run/feature.ts", "feature.ts", { line: 42 });
  });

  it.each(["page.html", "page.HTM"])("only sends browser and side-panel flags for created HTML, without coordinates or a modifier: %s", path => {
    const openEditorFile = vi.fn();
    useAppStore.setState({ openEditorFile });
    render(<FileChangeEvidenceCard {...props} path={path} patch={"@@ -0,0 +1 @@\n+<p>created</p>"} changeType="created" />);
    fireEvent.click(screen.getByRole("button", { name: "打开 " + path }), { metaKey: true, ctrlKey: true });
    expect(openWorkspaceLink).toHaveBeenCalledExactlyOnceWith(
      { path, name: path, workspaceRoot: "/project", conversationId: "file-owner" },
      undefined, expect.any(Function), { browserEnabled: true, openInSidePanel: true },
    );
    expect(openEditorFile).not.toHaveBeenCalled();
    expect(openWorkspacePreview).not.toHaveBeenCalled();
  });

  it("uses real add metadata when the caller has no explicit change type", () => {
    render(<FileChangeEvidenceCard {...props} path="page.html"
      patch={"diff --git a/page.html b/page.html\nnew file mode 100644\n--- /dev/null\n+++ b/page.html\n@@ -0,0 +1 @@\n+<p>created</p>"} />);
    fireEvent.click(screen.getByRole("button", { name: "打开 page.html" }));
    expect(openWorkspaceLink.mock.calls[0]?.[0]).toEqual({
      path: "page.html", name: "page.html", workspaceRoot: "/project", conversationId: "file-owner",
    });
    expect(openWorkspaceLink.mock.calls[0]?.[3]).toEqual({ browserEnabled: true, openInSidePanel: true });
  });

  it.each([
    { changeType: "updated" as const, path: "page.html", line: 84,
      patch: "--- a/page.html\n+++ b/page.html\n@@ -80,6 +84,7 @@\n first\n second\n third\n+added later\n fourth\n fifth\n sixth" },
    { changeType: "renamed" as const, path: "page.html", line: 84,
      patch: "diff --git a/old.html b/page.html\nsimilarity index 80%\nrename from old.html\nrename to page.html\n--- a/old.html\n+++ b/page.html\n@@ -80,3 +84,3 @@\n before\n-old\n+new\n after" },
    { changeType: "deleted" as const, path: "page.html", line: 80,
      patch: "diff --git a/page.html b/page.html\ndeleted file mode 100644\n--- a/page.html\n+++ /dev/null\n@@ -80,2 +79,0 @@\n-one\n-two" },
    { changeType: "created" as const, path: "page.ts", line: 1,
      patch: "diff --git a/page.ts b/page.ts\nnew file mode 100644\n--- /dev/null\n+++ b/page.ts\n@@ -0,0 +1 @@\n+const created = true;" },
  ])("opens $changeType $path through the preferred-file owner at native hunk line $line", ({ changeType, path, patch, line }) => {
    const openEditorFile = vi.fn();
    useAppStore.setState({ openEditorFile });
    render(<FileChangeEvidenceCard {...props} path={path} patch={patch} changeType={changeType} />);
    fireEvent.click(screen.getByRole("button", { name: "打开 " + path }), { metaKey: true });
    expect(openWorkspaceLink).toHaveBeenCalledExactlyOnceWith(
      { path, name: path, workspaceRoot: "/project", conversationId: "file-owner", line },
      undefined, expect.any(Function), { browserEnabled: false, openInSidePanel: false },
    );
    expect(openEditorFile).toHaveBeenCalledWith(path, path, { line });
  });

  it.each([
    { line: 100, patch: "--- a/src/feature.ts\n+++ b/src/feature.ts\n@@ -80,2 +79,0 @@\n-one\n-two\n@@ -100,1 +100,2 @@\n context\n+later addition" },
    { line: 1, patch: "diff --git a/src/old.ts b/src/feature.ts\nsimilarity index 100%\nrename from src/old.ts\nrename to src/feature.ts" },
    { line: 1, patch: "-old fragment\n+new fragment" },
    { line: 20, patch: "diff --git a/src/feature.ts b/src/feature.ts\n--- a/src/feature.ts\n+++ b/src/feature.ts\n@@ -20 +20 @@\n-old first\n+new first\ndiff --git a/other.ts b/other.ts\n--- a/other.ts\n+++ b/other.ts\n@@ -3 +3 @@\n-old second\n+new second" },
  ])("retains the native first-file, addition-priority or explicit fallback line $line", ({ patch, line }) => {
    render(<FileChangeEvidenceCard {...props} patch={patch} />);
    fireEvent.click(screen.getByRole("button", { name: "打开 src/feature.ts" }));
    expect(openWorkspaceLink.mock.calls[0]?.[0]).toMatchObject({ path: "src/feature.ts", line });
    expect(openWorkspaceLink.mock.calls[0]?.[0]).not.toHaveProperty("column");
  });

  it("W6FE1-14: keeps valid path clickable without line coordinates when patch has no hunk, and keeps blank path inert", () => {
    const openEditorFile = vi.fn();
    useAppStore.setState({ openEditorFile });
    const view = render(<FileChangeEvidenceCard {...props} patch="Diff contents unavailable" />);
    fireEvent.click(screen.getByRole("button", { name: "打开 src/feature.ts" }));
    expect(openWorkspaceLink).toHaveBeenCalledExactlyOnceWith(
      { path: "src/feature.ts", name: "feature.ts", workspaceRoot: "/project", conversationId: "file-owner" },
      undefined, expect.any(Function), { browserEnabled: false, openInSidePanel: false },
    );
    expect(openEditorFile).toHaveBeenCalledWith("src/feature.ts", "feature.ts", undefined);
    expect(screen.getByRole("button", { name: "复制" })).toBeTruthy();

    view.rerender(<FileChangeEvidenceCard {...props} path="" patch="Diff contents unavailable" />);
    expect(screen.queryByRole("button", { name: /打开/ })).toBeNull();
  });

  it("copies the complete original patch and clears the copied indication when the patch changes", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    const { container, rerender } = render(<FileChangeEvidenceCard {...props} />);
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "复制" })); });
    expect(writeText).toHaveBeenCalledWith(patch);
    expect(screen.getByRole("button", { name: "已复制" })).toBeTruthy();
    expect(container.querySelector('[data-reply-action-icon="copied"]')).toBeTruthy();
    rerender(<FileChangeEvidenceCard {...props} patch={patch.replace("+new value", "+later value")} />);
    expect(screen.getByRole("button", { name: "复制" })).toBeTruthy();
    expect(container.querySelector('[data-reply-action-icon="copy"]')).toBeTruthy();
    expect(writeText).toHaveBeenCalledTimes(1);
  });

  it("retains the copy action after an actual clipboard rejection", async () => {
    const writeText = vi.fn().mockRejectedValue(new Error("Clipboard permission denied"));
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    const { container } = render(<FileChangeEvidenceCard {...props} />);
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "复制" })); });
    expect(writeText).toHaveBeenCalledWith(patch);
    expect(screen.queryByRole("button", { name: "已复制" })).toBeNull();
    expect(screen.getByRole("button", { name: "复制" })).toBeTruthy();
    expect(container.querySelector('[data-reply-action-icon="copy"]')).toBeTruthy();
  });

  it("keeps a single clipboard request pending and re-enables copying after the native two-second indication", async () => {
    vi.useFakeTimers();
    let finishCopy!: () => void;
    const writeText = vi.fn(() => new Promise<void>(resolve => { finishCopy = resolve; }));
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    render(<FileChangeEvidenceCard {...props} />);
    fireEvent.click(screen.getByRole("button", { name: "复制" }));
    expect(screen.getByRole("button", { name: "复制" }).getAttribute("aria-busy")).toBe("true");
    expect(screen.getByRole("button", { name: "复制" }).getAttribute("aria-disabled")).toBe("true");
    fireEvent.click(screen.getByRole("button", { name: "复制" }));
    expect(writeText).toHaveBeenCalledTimes(1);
    await act(async () => { finishCopy(); });
    expect(screen.getByRole("button", { name: "已复制" }).getAttribute("aria-busy")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "已复制" }));
    expect(writeText).toHaveBeenCalledTimes(1);
    act(() => { vi.advanceTimersByTime(1999); });
    expect(screen.getByRole("button", { name: "已复制" })).toBeTruthy();
    act(() => { vi.advanceTimersByTime(1); });
    expect(screen.getByRole("button", { name: "复制" })).toBeTruthy();
  });
});
