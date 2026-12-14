// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { WorkspaceFileOwner } from "../stores/types";

const mocks = vi.hoisted(() => ({ tree: vi.fn(), branches: vi.fn() }));
vi.mock("../protocol/file-workspace", async load => ({ ...await load<typeof import("../protocol/file-workspace")>(),
  readFileWorkspaceTree: mocks.tree, readFileWorkspaceBranches: mocks.branches }));
vi.mock("../hooks/useDesktopPreferences", () => ({ useDesktopPreferences: () => ({ preferences: null }) }));
vi.mock("../desktop/runtime", async load => ({ ...await load<typeof import("../desktop/runtime")>(), desktop: () => null }));
vi.mock("../protocol/ws-outbox", () => ({ sendClientCommand: vi.fn() }));
import { useAppStore } from "../stores";
import { FilesPanel } from "./FilesPanel";
import { useFileBrowserShell } from "./file-browser-state";

beforeEach(() => {
  vi.clearAllMocks();
  useFileBrowserShell.setState({ treeVisible: false, treeWidth: 250, animateTree: false });
  useAppStore.setState({ pendingConversationSwitchId: null, isConnected: true, fileTreeVersion: 1,
    workspaceFileTabs: [], pendingWorkspaceFileTabId: null, panelSlots: [{ id: "chat", kind: "chat", focused: true }],
    quickOpenVisible: false, draft: "retained draft", attachments: [{ id: "keep", name: "keep.txt", type: "text/plain", size: 1, status: "ready" }] });
  mocks.tree.mockImplementation(async (owner: WorkspaceFileOwner) => ({ workspace_root: owner.browserRoot,
    requested_path: ".", entries: [{ name: "a.ts", path: "a.ts", is_dir: false, size_bytes: 1, modified_at: "", has_children: false }] }));
  mocks.branches.mockResolvedValue({ is_git_repo: false, branches: [], commits: [] });
});
afterEach(cleanup);

it("retains the conversation's Source owner when reopening a remembered browser directory outside cwd", async () => {
  const executionCwd = "file:///source/original", selected = "file:///outside%20%E7%94%A8%E6%88%B7";
  useAppStore.setState({ conversationId: "A", conversations: [{ id: "A", title: "A", updatedAt: "", executionCwd }],
    workingDirectory: "/controller/editor", fileBrowserRoots: { "conversation:A": selected } });
  render(<FilesPanel />);
  fireEvent.click(await screen.findByText("a.ts"));
  const owner = { scopeId: "conversation:A", conversationId: "A", executionCwd, browserRoot: selected };
  expect(mocks.tree).toHaveBeenCalledWith(owner, ".", expect.any(AbortSignal));
  await waitFor(() => expect(mocks.branches).toHaveBeenCalledWith(owner, expect.any(AbortSignal), undefined, selected));
  expect(useAppStore.getState().workspaceFileTabs[0]).toMatchObject({ owner, path: "a.ts", workspaceRoot: selected });
  expect(useAppStore.getState()).toMatchObject({ conversationId: "A", workingDirectory: "/controller/editor",
    draft: "retained draft", attachments: [{ name: "keep.txt" }] });
});

it("keeps Home's execution directory and drafts when browsing a remembered local directory", async () => {
  useAppStore.setState({ conversationId: null, conversations: [], workingDirectory: "/original",
    fileBrowserRoots: { "home:/original": "/outside" } });
  render(<FilesPanel />);
  fireEvent.click(await screen.findByText("a.ts"));
  const owner = { scopeId: "home:/original", conversationId: null, executionCwd: "/original", browserRoot: "/outside" };
  expect(mocks.tree).toHaveBeenCalledWith(owner, ".", expect.any(AbortSignal));
  await waitFor(() => expect(mocks.branches).toHaveBeenCalledWith(owner, expect.any(AbortSignal), undefined, "/outside"));
  expect(useAppStore.getState().workspaceFileTabs[0]).toMatchObject({ owner, path: "a.ts", workspaceRoot: "/outside" });
  expect(useAppStore.getState()).toMatchObject({ conversationId: null, workingDirectory: "/original",
    draft: "retained draft", attachments: [{ name: "keep.txt" }] });
});

it.each([
  ["file:///outside/100%", "/"],
  ["file:///outside/%FF", "/"],
  ["file:///C%3A/outside/100%", "C:"],
])("renders the filesystem root and opens a file without rewriting the executor URI %s", async (browserRoot, label) => {
  const executionCwd = "file:///source/original";
  useAppStore.setState({ appMode: "cowork", conversationId: "A", conversations: [{ id: "A", title: "A", updatedAt: "", executionCwd }],
    workingDirectory: "/controller/editor", fileBrowserRoots: { "conversation:A": browserRoot } });
  render(<FilesPanel />);
  expect(screen.getByRole("navigation", { name: "文件路径" }).textContent).toBe(label);
  fireEvent.click(await screen.findByText("a.ts"));
  const owner = { scopeId: "conversation:A", conversationId: "A", executionCwd, browserRoot };
  expect(mocks.tree).toHaveBeenCalledWith(owner, ".", expect.any(AbortSignal));
  expect(useAppStore.getState().workspaceFileTabs[0]).toMatchObject({ owner, path: "a.ts", workspaceRoot: browserRoot });
});
