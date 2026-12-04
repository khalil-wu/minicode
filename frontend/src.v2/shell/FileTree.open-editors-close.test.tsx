/* @vitest-environment jsdom */
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LanguageProvider } from "../i18n";
import { FileTree } from "./FileTree";
import { useAppStore } from "../stores";
import { clearEditorWorkspaceBufferCacheForTests } from "../stores/shared-helpers";

const mocks = vi.hoisted(() => ({
  listWorkspaceTree: vi.fn(),
  compareWriteWorkspaceFile: vi.fn(),
  showChoice: vi.fn(),
  showConfirm: vi.fn(),
  pushToast: vi.fn(),
}));

vi.mock("../protocol/workspace", async (load) => ({
  ...await load<typeof import("../protocol/workspace")>(),
  listWorkspaceTree: mocks.listWorkspaceTree,
  compareWriteWorkspaceFile: mocks.compareWriteWorkspaceFile,
}));

vi.mock("../overlays/DialogService", () => ({
  showChoice: mocks.showChoice,
  showConfirm: mocks.showConfirm,
  showPrompt: vi.fn(),
  showAlert: vi.fn(),
}));

vi.mock("../overlays/ToastContainer", () => ({
  pushToast: mocks.pushToast,
}));

const WORKSPACE = "/workspace/open-editors-dirty-close";

function seedDirtyTab(overrides: Partial<ReturnType<typeof useAppStore.getState>["editorTabs"][number]> = {}) {
  useAppStore.setState({
    workingDirectory: WORKSPACE,
    conversationId: "conv-1",
    editorTabs: [
      {
        id: "tab-app",
        path: "src/app.ts",
        content: "export const value = 2;\n",
        original: "export const value = 1;\n",
        contentHash: "hash-v1",
        language: "typescript",
        loading: false,
        readOnly: false,
        pinned: false,
        ...overrides,
      },
    ],
    activeTabPath: "src/app.ts",
  });
}

function renderFileTree() {
  const view = render(
    <LanguageProvider locale="zh-CN">
      <FileTree />
    </LanguageProvider>,
  );
  return view;
}

async function openAndGetCloseButton(name = "app.ts") {
  const summary = await screen.findByText(/已打开的编辑器/);
  fireEvent.click(summary);
  return screen.findByRole("button", { name: `从已打开列表关闭 ${name}` });
}

describe("E11 / OPEN-EDITORS-DIRTY-CLOSE: FileTree Open Editors close guard", () => {
  beforeEach(() => {
    clearEditorWorkspaceBufferCacheForTests();
    vi.clearAllMocks();
    localStorage.clear();
    mocks.listWorkspaceTree.mockResolvedValue({
      path: WORKSPACE,
      name: "open-editors-dirty-close",
      is_dir: true,
      children: [{ name: "src", path: "src", is_dir: true, children: [] }],
    });
  });

  afterEach(() => {
    cleanup();
  });

  it("prompts Save/Discard/Cancel when closing a dirty tab from Open Editors and respects Cancel", async () => {
    seedDirtyTab();
    mocks.showChoice.mockResolvedValueOnce(null);

    renderFileTree();
    const closeBtn = await openAndGetCloseButton();
    fireEvent.click(closeBtn);

    await waitFor(() => expect(mocks.showChoice).toHaveBeenCalledTimes(1));
    expect(mocks.compareWriteWorkspaceFile).not.toHaveBeenCalled();
    const tabs = useAppStore.getState().editorTabs;
    expect(tabs).toHaveLength(1);
    expect(tabs[0].content).toBe("export const value = 2;\n");
  });

  it("closes dirty tab without writing when user chooses Discard", async () => {
    seedDirtyTab();
    mocks.showChoice.mockResolvedValueOnce(false);

    renderFileTree();
    fireEvent.click(await openAndGetCloseButton());

    await waitFor(() => expect(useAppStore.getState().editorTabs).toHaveLength(0));
    expect(mocks.compareWriteWorkspaceFile).not.toHaveBeenCalled();
  });

  it("saves via compareWriteWorkspaceFile before closing when user chooses Save", async () => {
    seedDirtyTab();
    mocks.showChoice.mockResolvedValueOnce(true);
    mocks.compareWriteWorkspaceFile.mockResolvedValueOnce({
      ok: true,
      file: {
        path: "src/app.ts",
        content_hash: "hash-v2",
        size_bytes: 24,
      },
    });

    renderFileTree();
    fireEvent.click(await openAndGetCloseButton());

    await waitFor(() => expect(useAppStore.getState().editorTabs).toHaveLength(0));
    expect(mocks.compareWriteWorkspaceFile).toHaveBeenCalledWith(
      "src/app.ts",
      "hash-v1",
      "export const value = 2;\n",
      WORKSPACE,
      undefined,
    );
  });

  it("keeps dirty tab open and warns on disk conflict when Save fails", async () => {
    seedDirtyTab();
    mocks.showChoice.mockResolvedValueOnce(true);
    mocks.compareWriteWorkspaceFile.mockResolvedValueOnce({
      ok: false,
      conflict: true,
      message: "conflict",
    });

    renderFileTree();
    fireEvent.click(await openAndGetCloseButton());

    await waitFor(() => expect(mocks.pushToast).toHaveBeenCalled());
    const tabs = useAppStore.getState().editorTabs;
    expect(tabs).toHaveLength(1);
    expect(tabs[0].content).toBe("export const value = 2;\n");
    expect(tabs[0].externalChanged).toBe(true);
  });

  it("delegates to mounted EditorPanel close handler via editor:close-tab CustomEvent when present", async () => {
    seedDirtyTab();
    const delegated = vi.fn();
    const listener = (event: Event) => {
      if (event instanceof CustomEvent && event.detail) {
        delegated(event.detail.path, event.detail.expectedId);
        event.detail.handled = true;
        event.detail.result = Promise.resolve(false);
      }
    };
    window.addEventListener("editor:close-tab", listener);
    try {
      renderFileTree();
      fireEvent.click(await openAndGetCloseButton());
      await waitFor(() => expect(delegated).toHaveBeenCalledWith("src/app.ts", "tab-app"));
      expect(mocks.showChoice).not.toHaveBeenCalled();
      expect(useAppStore.getState().editorTabs).toHaveLength(1);
    } finally {
      window.removeEventListener("editor:close-tab", listener);
    }
  });
});
