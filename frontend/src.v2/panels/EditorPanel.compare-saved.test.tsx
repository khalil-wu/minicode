/* @vitest-environment jsdom */
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LanguageProvider } from "../i18n";
import { useAppStore } from "../stores";
import { clearEditorWorkspaceBufferCacheForTests } from "../stores/shared-helpers";
import { EditorPanel } from "./EditorPanel";

const mocks = vi.hoisted(() => ({
  readWorkspaceFile: vi.fn(),
  compareWriteWorkspaceFile: vi.fn(),
  pushToast: vi.fn(),
}));

vi.mock("@monaco-editor/react", () => ({
  default: ({ value, onChange }: { value?: string; onChange?: (v: string) => void }) => (
    <textarea
      data-testid="mock-monaco-editor"
      value={value ?? ""}
      onChange={(e) => onChange?.(e.target.value)}
    />
  ),
}));

vi.mock("../components/MonacoDiffView", () => ({
  MonacoDiffView: ({
    originalContent,
    modifiedContent,
    readOnly,
    onChangeModified,
  }: {
    originalContent?: string;
    modifiedContent?: string;
    readOnly?: boolean;
    onChangeModified?: (v: string) => void;
  }) => (
    <div data-testid="mock-monaco-diff">
      <pre data-testid="diff-original">{originalContent ?? ""}</pre>
      <textarea
        data-testid="diff-modified"
        readOnly={readOnly}
        value={modifiedContent ?? ""}
        onChange={(e) => onChangeModified?.(e.target.value)}
      />
    </div>
  ),
}));

vi.mock("../protocol/workspace", async (load) => ({
  ...(await load<typeof import("../protocol/workspace")>()),
  readWorkspaceFile: mocks.readWorkspaceFile,
  compareWriteWorkspaceFile: mocks.compareWriteWorkspaceFile,
  listWorkspaceTree: vi.fn().mockResolvedValue({ path: "/workspace/compare", name: "compare", is_dir: true, children: [] }),
  searchWorkspaceFiles: vi.fn().mockResolvedValue([]),
  fetchWorkspaceGitHeadFile: vi.fn().mockResolvedValue(null),
  fetchWorkspaceGitDiff: vi.fn().mockResolvedValue(null),
}));

vi.mock("../overlays/ToastContainer", () => ({
  pushToast: mocks.pushToast,
}));

vi.mock("../desktop/runtime", async (load) => ({
  ...(await load<typeof import("../desktop/runtime")>()),
  isDesktop: () => false,
}));

const WORKSPACE = "/workspace/compare-parity";

function seedConflictTab() {
  useAppStore.setState({
    workingDirectory: WORKSPACE,
    conversationId: "conv-compare-1",
    editorTabs: [
      {
        id: "tab-conflict",
        path: "conflict.ts",
        content: "export const LOCAL_BUFFER = 101;\n",
        original: "export const original = 1;\n",
        contentHash: "hash-orig-1",
        language: "typescript",
        loading: false,
        readOnly: false,
        externalChanged: true,
        pinned: false,
      },
    ],
    activeTabPath: "conflict.ts",
    secondaryTabPath: null,
  });
}

async function clickCompareWithSaved() {
  const moreBtn = await screen.findByRole("button", { name: "更多编辑器操作" });
  fireEvent.click(moreBtn);
  const compareItem = await screen.findByRole("menuitem", { name: "与已保存内容对比" });
  fireEvent.click(compareItem);
}

describe("E12 & E13: EditorPanel compare-with-saved live disk & reload sync", () => {
  beforeEach(() => {
    clearEditorWorkspaceBufferCacheForTests();
    vi.clearAllMocks();
    localStorage.clear();
  });

  afterEach(() => {
    cleanup();
  });

  it("E12: reads live disk file for Compare with Saved instead of stale open-time original", async () => {
    seedConflictTab();
    mocks.readWorkspaceFile.mockResolvedValueOnce({
      path: "conflict.ts",
      content: "export const EXTERNAL_DISK = 303;\n",
      content_hash: "hash-disk-303",
      size_bytes: 34,
      read_only: false,
    });

    render(
      <LanguageProvider locale="zh-CN">
        <EditorPanel />
      </LanguageProvider>,
    );

    await clickCompareWithSaved();

    await waitFor(() => expect(screen.getByTestId("diff-original").textContent).toBe("export const EXTERNAL_DISK = 303;\n"));
    expect((screen.getByTestId("diff-modified") as HTMLTextAreaElement).value).toBe("export const LOCAL_BUFFER = 101;\n");
    expect(screen.getByTestId("diff-original").textContent).not.toContain("original = 1");
  });

  it("E12: shows explicit error toast and does not spoof stale original when disk read fails", async () => {
    seedConflictTab();
    mocks.readWorkspaceFile.mockRejectedValueOnce(new Error("disk unavailable"));

    render(
      <LanguageProvider locale="zh-CN">
        <EditorPanel />
      </LanguageProvider>,
    );

    await clickCompareWithSaved();

    await waitFor(() => expect(mocks.pushToast).toHaveBeenCalled());
    expect(screen.queryByTestId("mock-monaco-diff")).toBeNull();
  });

  it("E13: reloading from disk while compare view is open updates both panes so subsequent edits never resurrect stale content", async () => {
    seedConflictTab();
    mocks.readWorkspaceFile
      .mockResolvedValueOnce({
        path: "conflict.ts",
        content: "export const EXTERNAL_DISK = 303;\n",
        content_hash: "hash-disk-303",
        size_bytes: 34,
        read_only: false,
      })
      .mockResolvedValueOnce({
        path: "conflict.ts",
        content: "export const EXTERNAL_DISK = 303;\n",
        content_hash: "hash-disk-303",
        size_bytes: 34,
        read_only: false,
      });

    render(
      <LanguageProvider locale="zh-CN">
        <EditorPanel />
      </LanguageProvider>,
    );

    await clickCompareWithSaved();
    await waitFor(() => expect(screen.getByTestId("diff-original").textContent).toBe("export const EXTERNAL_DISK = 303;\n"));

    // Click Reload from Disk banner button while compare view is open
    const reloadBtn = await screen.findByRole("button", { name: "重新加载" });
    fireEvent.click(reloadBtn);

    await waitFor(() => {
      expect((screen.getByTestId("diff-modified") as HTMLTextAreaElement).value).toBe("export const EXTERNAL_DISK = 303;\n");
    });

    // Type in compare view modified editor: must build on reloaded EXTERNAL_DISK = 303, never LOCAL_BUFFER = 101
    fireEvent.change(screen.getByTestId("diff-modified"), {
      target: { value: "export const EXTERNAL_DISK = 303;\n// typed_after_reload\n" },
    });

    const tab = useAppStore.getState().editorTabs.find((t) => t.path === "conflict.ts");
    expect(tab?.content).toBe("export const EXTERNAL_DISK = 303;\n// typed_after_reload\n");
    expect(tab?.content).not.toContain("LOCAL_BUFFER");
    expect(tab?.original).toBe("export const EXTERNAL_DISK = 303;\n");
  });

  it("E12: discards stale in-flight compare read when workspace changes", async () => {
    seedConflictTab();
    let resolveRead!: (value: unknown) => void;
    mocks.readWorkspaceFile.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveRead = resolve;
      }),
    );

    render(
      <LanguageProvider locale="zh-CN">
        <EditorPanel />
      </LanguageProvider>,
    );

    await clickCompareWithSaved();
    useAppStore.setState({ workingDirectory: "/workspace/other-root", editorTabs: [], activeTabPath: null });

    resolveRead({
      path: "conflict.ts",
      content: "export const EXTERNAL_DISK = 303;\n",
      content_hash: "hash-disk-303",
      size_bytes: 34,
      read_only: false,
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.queryByTestId("mock-monaco-diff")).toBeNull();
  });
});
