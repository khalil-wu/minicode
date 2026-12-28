/* @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LanguageProvider } from "../i18n";
import { useAppStore } from "../stores";
import type { EditorTab } from "../stores/types";
import { clearEditorWorkspaceBufferCacheForTests } from "../stores/shared-helpers";
import { bindWorkspaceOwnerRuntime } from "../protocol/workspace-owner";
import { useWorkbenchStatusStore } from "../shell/workbench-status-store";
import { ApiError } from "../protocol/api";
import { EditorPanel } from "./EditorPanel";
import { editorModelUri } from "./monaco-language-services";
import { captureWorkspaceGitRefreshOwner } from "../lib/refresh-workspace-git-snapshot";
import type { EditorScmOpenRequest, EditorScmRequestWindow } from "./editor-scm-comparison";

const mocks = vi.hoisted(() => ({ read: vi.fn(), fileRead: vi.fn(), toast: vi.fn(), callbacks: [] as Array<((value: string) => void) | undefined> }));
vi.mock("@monaco-editor/react", () => ({ default: ({ value, onChange }: { value: string; onChange?: (value: string) => void }) =>
  <textarea data-testid="scm-buffer" value={value ?? ""} onChange={event => onChange?.(event.target.value)} /> }));
vi.mock("../components/MonacoDiffView", () => ({ MonacoDiffView: ({ originalContent, modifiedContent, readOnly, onChangeModified, modifiedModelPath }: {
  originalContent: string; modifiedContent: string; readOnly: boolean; onChangeModified?: (value: string) => void; modifiedModelPath?: string;
}) => { mocks.callbacks.push(onChangeModified); return <div data-testid="scm-diff" data-modified-model={modifiedModelPath}>
  <pre data-testid="scm-original">{originalContent}</pre><textarea data-testid="scm-modified" value={modifiedContent} readOnly={readOnly}
    onChange={event => onChangeModified?.(event.target.value)} />
</div>; } }));
vi.mock("../protocol/file-workspace", async load => ({ ...(await load<typeof import("../protocol/file-workspace")>()), readWorkspaceGitEditorText: mocks.read }));
vi.mock("../protocol/workspace", async load => ({ ...(await load<typeof import("../protocol/workspace")>()),
  readWorkspaceFile: mocks.fileRead, compareWriteWorkspaceFile: vi.fn(),
  listWorkspaceTree: vi.fn().mockResolvedValue({ path: "/workspace/scm", name: "scm", is_dir: true, children: [] }),
  searchWorkspaceFiles: vi.fn().mockResolvedValue([]), fetchWorkspaceGitHeadFile: vi.fn().mockResolvedValue(null),
  fetchWorkspaceGitDiff: vi.fn().mockResolvedValue(null), fetchWorkspaceGitStatus: vi.fn().mockResolvedValue(null) }));
vi.mock("../desktop/runtime", async load => ({ ...(await load<typeof import("../desktop/runtime")>()), isDesktop: () => false }));
vi.mock("../overlays/ToastContainer", () => ({ pushToast: mocks.toast, dismissToast: vi.fn() }));

const ROOT = "/workspace/scm";
const owner = { session_id: "scm-window", conversation_id: "scm-conversation", environment_id: "host-A", path_uri: "file:///workspace/scm/file.txt" };
const base: EditorTab = { id: "scm-tab", path: "file.txt", content: "buffer C", original: "disk D", workspaceOwner: owner,
  contentHash: "semantic-disk", byteHash: "raw-disk", encoding: "gb18030", diskEncoding: "gbk", diskContent: "disk D",
  encodingDirty: true, encodingVersion: 4, loading: false, readOnly: false };
const latest = () => useAppStore.getState().editorTabs.find(tab => tab.id === base.id)!;
const metadata = (tab: EditorTab) => ({ original: tab.original, contentHash: tab.contentHash, byteHash: tab.byteHash,
  encoding: tab.encoding, diskEncoding: tab.diskEncoding, diskContent: tab.diskContent, encodingDirty: tab.encodingDirty,
  encodingVersion: tab.encodingVersion, workspaceOwner: tab.workspaceOwner });
function mount(patch: Partial<EditorTab> = {}) {
  const state = useAppStore.getState();
  useAppStore.setState({ workingDirectory: ROOT, conversationId: owner.conversation_id, conversations: [], appMode: "code",
    editorTabs: [{ ...base, ...patch }], activeTabPath: "file.txt", activeEditorPath: "file.txt", fileChanges: [],
    workbenchPreferences: { ...state.workbenchPreferences, autoSave: "off", formatOnSave: false },
    panelSlots: [{ id: "editor", kind: "editor", label: "File", focused: true }] });
  render(<LanguageProvider locale="en-US"><EditorPanel /></LanguageProvider>);
}
function request(section: EditorScmOpenRequest["section"] = "working"): EditorScmOpenRequest {
  return { path: "file.txt", section, workspaceRoot: ROOT, timestamp: Date.now(), owner: captureWorkspaceGitRefreshOwner(ROOT) };
}
function open(section?: EditorScmOpenRequest["section"]) {
  act(() => window.dispatchEvent(new CustomEvent("editor:open-git-diff", { detail: request(section) })));
}
function deferred<T>() { let resolve!: (value: T) => void; let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; }

beforeEach(() => {
  clearEditorWorkspaceBufferCacheForTests(); localStorage.clear(); vi.clearAllMocks(); mocks.callbacks.length = 0;
  mocks.read.mockImplementation(async (_path, _root, source, side) => ({ content: source === "staged" && side === "old" ? "HEAD A" : "index B" }));
  bindWorkspaceOwnerRuntime(() => ({ session_id: owner.session_id, conversation_id: useAppStore.getState().conversationId || "", workspace_root: useAppStore.getState().workingDirectory }));
  useWorkbenchStatusStore.setState({ globalStatusBarMounted: true, editorSnapshot: null });
});
afterEach(() => {
  cleanup();
  delete (window as EditorScmRequestWindow).__minicodePendingGitDiff;
  useWorkbenchStatusStore.setState({ globalStatusBarMounted: false, editorSnapshot: null });
});

describe("central SCM Diff ownership and sides", () => {
  it("shows HEAD A → index B as read-only while leaving buffer C and encoding drafts untouched", async () => {
    mount(); const before = metadata(latest()); open("staged");
    expect((await screen.findByTestId("scm-original")).textContent).toBe("HEAD A");
    expect((screen.getByTestId("scm-modified") as HTMLTextAreaElement).value).toBe("index B");
    expect(screen.getByTestId("scm-modified").hasAttribute("readonly")).toBe(true);
    expect(screen.getByTestId("scm-diff").hasAttribute("data-modified-model")).toBe(false);
    expect(mocks.callbacks.at(-1)).toBeUndefined(); expect(latest().content).toBe("buffer C");
    expect(metadata(latest())).toEqual(before);
    expect(mocks.read.mock.calls.map(call => call.slice(0, 6))).toEqual([
      ["file.txt", ROOT, "staged", "old", owner, "gbk"], ["file.txt", ROOT, "staged", "new", owner, "gbk"]]);
  });

  it("shows index B → the latest unsaved buffer and applies edits without replacing encoding metadata", async () => {
    const read = deferred<{ content: string }>(); mocks.read.mockReturnValue(read.promise); mount(); const before = metadata(latest()); open();
    await waitFor(() => expect(mocks.read).toHaveBeenCalled());
    act(() => useAppStore.getState().updateTabContent("file.txt", "newest buffer C"));
    await act(async () => read.resolve({ content: "index B" }));
    expect((await screen.findByTestId("scm-original")).textContent).toBe("index B");
    expect((screen.getByTestId("scm-modified") as HTMLTextAreaElement).value).toBe("newest buffer C");
    expect(screen.getByTestId("scm-diff").getAttribute("data-modified-model")).toBe(editorModelUri("file.txt", ROOT));
    fireEvent.change(screen.getByTestId("scm-modified"), { target: { value: "edited buffer C" } });
    expect(latest().content).toBe("edited buffer C"); expect(metadata(latest())).toEqual(before);
  });

  it("keeps the captured index side when a clean disk buffer reloads in the background", async () => {
    mocks.fileRead.mockResolvedValue({ path: "file.txt", content: "new disk E", content_hash: "new semantic", byte_hash: "new bytes", encoding: "gbk", ...owner });
    mount({ content: "disk D", encoding: "gbk", encodingDirty: false }); open("staged");
    await screen.findByTestId("scm-diff");
    act(() => useAppStore.getState().addFileChange({ path: "file.txt", event: "modify", timestamp: 1 }));
    await waitFor(() => expect(latest().content).toBe("new disk E"));
    expect((screen.getByTestId("scm-modified") as HTMLTextAreaElement).value).toBe("index B");
  });

  it("renders a staged deletion with an empty index side even when opening the disk file failed", async () => {
    mocks.read.mockImplementation(async (_path, _root, _source, side) => ({ content: side === "old" ? "deleted HEAD" : "" }));
    mount({ content: "", original: "", error: "File not found" }); open("staged");
    expect((await screen.findByTestId("scm-original")).textContent).toBe("deleted HEAD");
    expect((screen.getByTestId("scm-modified") as HTMLTextAreaElement).value).toBe(""); expect(screen.getByTestId("scm-modified").hasAttribute("readonly")).toBe(true);
  });

  it("keeps an untracked original exactly empty while preserving unsaved contents", async () => {
    mount(); open("untracked"); expect((await screen.findByTestId("scm-original")).textContent).toBe("");
    expect((screen.getByTestId("scm-modified") as HTMLTextAreaElement).value).toBe("buffer C"); expect(mocks.read).not.toHaveBeenCalled();
  });

  it("discards an SCM click before the file loads after switching conversations in the same workspace", async () => {
    const file = deferred<{ path: string; content: string; content_hash: string }>();
    mocks.fileRead.mockReturnValue(file.promise);
    mount({ content: "", original: "", diskContent: "", encodingDirty: false, loading: true });
    await waitFor(() => expect(mocks.fileRead).toHaveBeenCalled());
    open("staged");
    expect(mocks.read).not.toHaveBeenCalled();

    act(() => useAppStore.setState({ conversationId: "another-conversation" }));
    await act(async () => file.resolve({ path: "file.txt", content: "disk", content_hash: "new-disk" }));
    await waitFor(() => expect(latest().loading).toBe(false));
    expect(mocks.read).not.toHaveBeenCalled();
    expect(screen.queryByTestId("scm-diff")).toBeNull();

    open("staged");
    expect((await screen.findByTestId("scm-original")).textContent).toBe("HEAD A");
    expect(mocks.read.mock.calls[0][4]?.conversation_id).toBe("another-conversation");
  });

  it("discards a lazy SCM click if the conversation changed and returned before EditorPanel mounted", async () => {
    const pendingWindow = window as EditorScmRequestWindow;
    useAppStore.setState({ workingDirectory: ROOT, conversationId: owner.conversation_id });
    pendingWindow.__minicodePendingGitDiff = request("staged");
    useAppStore.setState({ conversationId: "another-conversation" });
    useAppStore.setState({ conversationId: owner.conversation_id });
    mount();

    await act(async () => {});
    expect(mocks.read).not.toHaveBeenCalled();
    expect(screen.queryByTestId("scm-diff")).toBeNull();
    expect(pendingWindow.__minicodePendingGitDiff).toBeUndefined();

    open("staged");
    expect((await screen.findByTestId("scm-original")).textContent).toBe("HEAD A");
  });

  it.each(["environment_id", "path_uri", "session_id"] as const)("rejects delayed results after an %s owner A→B→A transition", async field => {
    const read = deferred<{ content: string }>(); mocks.read.mockReturnValue(read.promise); mount(); open();
    await waitFor(() => expect(mocks.read).toHaveBeenCalled()); const tab = latest();
    act(() => { useAppStore.setState({ editorTabs: [{ ...tab, workspaceOwner: { ...owner, [field]: "other-owner" } }] });
      useAppStore.setState({ editorTabs: [tab] }); });
    await act(async () => read.resolve({ content: "stale index" }));
    expect(screen.queryByTestId("scm-diff")).toBeNull(); expect(latest().content).toBe("buffer C");
  });

  it.each(["workspace", "conversation", "tab"] as const)("rejects delayed results after a %s A→B→A transition", async kind => {
    const read = deferred<{ content: string }>(); mocks.read.mockReturnValue(read.promise); mount(); open();
    await waitFor(() => expect(mocks.read).toHaveBeenCalled()); const tab = latest();
    act(() => {
      if (kind === "workspace") { useAppStore.setState({ workingDirectory: "/workspace/other" }); useAppStore.setState({ workingDirectory: ROOT, editorTabs: [tab], activeTabPath: tab.path }); }
      else if (kind === "conversation") { useAppStore.setState({ conversationId: "other-conversation" }); useAppStore.setState({ conversationId: owner.conversation_id, editorTabs: [tab] }); }
      else { useAppStore.setState({ activeTabPath: "other.txt" }); useAppStore.setState({ activeTabPath: tab.path }); }
    });
    await act(async () => read.resolve({ content: "stale index" }));
    expect(screen.queryByTestId("scm-diff")).toBeNull(); expect(latest().content).toBe("buffer C");
  });

  it("rejects an obsolete editable callback after closing or reopening a staged comparison", async () => {
    mount(); open(); await screen.findByTestId("scm-diff"); const edit = mocks.callbacks.at(-1)!;
    fireEvent.click(screen.getByRole("button", { name: "Close compare" })); act(() => edit("stale closed edit"));
    expect(latest().content).toBe("buffer C"); open("staged"); await screen.findByTestId("scm-diff");
    act(() => edit("stale staged edit")); expect(latest().content).toBe("buffer C");
  });

  it("reports actual content errors without fabricating an empty original", async () => {
    mocks.read.mockRejectedValue(new ApiError(403, "Permission denied")); mount(); open();
    await waitFor(() => expect(mocks.toast).toHaveBeenCalled()); expect(screen.queryByTestId("scm-diff")).toBeNull();
    expect(latest().content).toBe("buffer C"); expect(mocks.read).toHaveBeenCalledTimes(1);
  });
});
