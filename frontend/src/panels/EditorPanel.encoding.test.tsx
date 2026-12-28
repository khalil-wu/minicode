/* @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LanguageProvider } from "../i18n";
import { useAppStore } from "../stores";
import { cacheEditorStateForWorkspace, clearEditorWorkspaceBufferCacheForTests, editorStateForWorkspace } from "../stores/shared-helpers";
import { bindWorkspaceOwnerRuntime } from "../protocol/workspace-owner";
import { useWorkbenchStatusStore } from "../shell/workbench-status-store";
import { EditorPanel } from "./EditorPanel";
import type { EditorTab } from "../stores/types";

const mocks = vi.hoisted(() => {
  document.queryCommandSupported = () => false;
  Object.defineProperty(globalThis, "CSS", { configurable: true, value: { escape: (value: string) => value.replace(/[^\w-]/g, character => `\\${character}`) } });
  return { read: vi.fn(), write: vi.fn(), confirm: vi.fn(), toast: vi.fn() };
});
vi.mock("@monaco-editor/react", () => ({ loader: { config: vi.fn() }, default: ({ value, onChange }: { value: string; onChange?: (value: string) => void }) =>
  <textarea data-testid="encoding-editor" value={value ?? ""} onChange={event => onChange?.(event.target.value)} /> }));
vi.mock("../protocol/workspace", async load => ({ ...(await load<typeof import("../protocol/workspace")>()),
  readWorkspaceFile: mocks.read, compareWriteWorkspaceFile: mocks.write,
  listWorkspaceTree: vi.fn().mockResolvedValue({ path: "/workspace/encoding", name: "encoding", is_dir: true, children: [] }),
  searchWorkspaceFiles: vi.fn().mockResolvedValue([]), fetchWorkspaceGitHeadFile: vi.fn().mockResolvedValue(null),
  fetchWorkspaceGitDiff: vi.fn().mockResolvedValue(null) }));
vi.mock("../desktop/runtime", async load => ({ ...(await load<typeof import("../desktop/runtime")>()), isDesktop: () => false }));
vi.mock("../overlays/ToastContainer", () => ({ pushToast: mocks.toast, dismissToast: vi.fn() }));
vi.mock("../overlays/DialogService", async load => ({ ...(await load<typeof import("../overlays/DialogService")>()), showConfirm: mocks.confirm }));

const ROOT = "/workspace/encoding";
const baseTab: EditorTab = { id: "encoding-tab", path: "file.txt", content: "中文 😀", original: "中文 😀",
  workspaceOwner: { session_id: "encoding-window", conversation_id: "encoding-conversation", environment_id: "local", path_uri: "file:///workspace/encoding/file.txt" },
  contentHash: "semantic-original", byteHash: "raw-original", encoding: "utf8", diskEncoding: "utf8", diskContent: "中文 😀",
  loading: false, readOnly: false };
const latest = () => useAppStore.getState().editorTabs.find(tab => tab.id === baseTab.id)!;
function mount(patch: Partial<EditorTab> = {}) {
  const state = useAppStore.getState();
  useAppStore.setState({ workingDirectory: ROOT, conversationId: "encoding-conversation", appMode: "code", editorTabs: [{ ...baseTab, ...patch }],
    activeTabPath: "file.txt", activeEditorPath: "file.txt", fileChanges: [],
    workbenchPreferences: { ...state.workbenchPreferences, autoSave: "off", formatOnSave: false },
    panelSlots: [{ id: "editor", kind: "editor", label: "File", focused: true }] });
  render(<LanguageProvider locale="en-US"><EditorPanel /></LanguageProvider>);
}
async function choose(action: "save" | "reopen", id: string) {
  await waitFor(() => expect(useWorkbenchStatusStore.getState().editorSnapshot?.onChangeEncoding).toBeTypeOf("function"));
  act(() => useWorkbenchStatusStore.getState().editorSnapshot?.onChangeEncoding?.());
  if (!latest().readOnly) fireEvent.click(await screen.findByRole("option", { name: action === "save" ? "Save with Encoding" : "Reopen with Encoding" }));
  const input = await screen.findByRole("combobox", { name: action === "save" ? "Select File Encoding to Save with" : "Select File Encoding to Reopen File" });
  fireEvent.change(input, { target: { value: id } });
  fireEvent.keyDown(input, { key: "Enter" });
}
const saved = (encoding: string, content: string, suffix: string) => ({ ok: true, file: { path: "file.txt", encoding, content,
  content_hash: `semantic-${suffix}`, byte_hash: `raw-${suffix}`, size_bytes: 7 } });
function deferred<T>() { let resolve!: (value: T) => void; const promise = new Promise<T>(r => { resolve = r; }); return { promise, resolve }; }

beforeEach(() => {
  clearEditorWorkspaceBufferCacheForTests(); localStorage.clear(); vi.clearAllMocks();
  bindWorkspaceOwnerRuntime(() => ({ session_id: "encoding-window", conversation_id: useAppStore.getState().conversationId || "", workspace_root: ROOT }));
  useWorkbenchStatusStore.setState({ globalStatusBarMounted: true, editorSnapshot: null });
});
afterEach(() => { cleanup(); useWorkbenchStatusStore.setState({ globalStatusBarMounted: false, editorSnapshot: null }); });

describe("native encoding read/save/reopen chain", () => {
  it.each(["text", "encoding"] as const)("settles automatic loading without replacing a resolved %s draft after a conflict", async (kind) => {
    mocks.read.mockResolvedValue({ path: "file.txt", content: "external disk", encoding: "utf16le", byte_hash: "external-bytes", content_hash: "external-hash" });
    mount({ loading: true, externalChanged: true, content: kind === "text" ? "UNSAVED" : baseTab.content,
      encoding: "windows1252", diskEncoding: "utf16le", encodingDirty: true, encodingVersion: 1 });
    await waitFor(() => expect(latest().loading).toBe(false));
    expect(mocks.read).not.toHaveBeenCalled();
    expect(latest()).toMatchObject({ content: kind === "text" ? "UNSAVED" : baseTab.content, original: baseTab.original,
      encoding: "windows1252", diskEncoding: "utf16le", encodingDirty: true, encodingVersion: 1,
      byteHash: "raw-original", contentHash: "semantic-original", externalChanged: true });
  });

  it("keeps the submitted codec and newer text when a loading flag arrives during a save", async () => {
    const write = deferred<object>(); mocks.write.mockReturnValue(write.promise); mount();
    await choose("save", "gbk"); await waitFor(() => expect(mocks.write).toHaveBeenCalledTimes(1));
    act(() => useAppStore.setState({ editorTabs: [{ ...latest(), content: "newer edits", loading: true }] }));
    await waitFor(() => expect(latest().loading).toBe(false));
    expect(mocks.read).not.toHaveBeenCalled();
    await act(async () => write.resolve(saved("gbk", "中文 ?", "saved")));
    expect(latest()).toMatchObject({ content: "newer edits", original: baseTab.content, encoding: "gbk", byteHash: "raw-saved", encodingDirty: false });
  });

  it.each(["echo", "external"] as const)("reconciles a %s watcher event after the encoding save ACK without losing newer edits", async (event) => {
    const write = deferred<object>(); mocks.write.mockReturnValue(write.promise);
    mocks.read.mockResolvedValue({ path: "file.txt", content: event === "echo" ? "中文 ?" : "external disk",
      encoding: "gbk", byte_hash: event === "echo" ? "raw-saved" : "external-bytes", content_hash: event === "echo" ? "semantic-saved" : "external-hash" });
    mount(); await choose("save", "gbk"); await waitFor(() => expect(mocks.write).toHaveBeenCalledTimes(1));
    act(() => {
      useAppStore.getState().updateTabContent("file.txt", "newer edits");
      useAppStore.getState().addFileChange({ path: "file.txt", event: "change", timestamp: 1 });
    });
    expect(mocks.read).not.toHaveBeenCalled();
    await act(async () => write.resolve(saved("gbk", "中文 ?", "saved")));
    await waitFor(() => expect(mocks.read).toHaveBeenCalledTimes(1));
    expect(latest()).toMatchObject({ content: "newer edits", original: baseTab.content, diskContent: "中文 ?",
      encoding: "gbk", diskEncoding: "gbk", byteHash: "raw-saved", externalChanged: event === "external" });
  });

  it("detects an external write immediately after a successful save without a time suppression window", async () => {
    mocks.write.mockResolvedValue(saved("gbk", "中文 ?", "saved"));
    mocks.read.mockResolvedValue({ path: "file.txt", content: "external disk", encoding: "gbk", byte_hash: "external-bytes", content_hash: "external-hash" });
    mount(); await choose("save", "gbk"); await waitFor(() => expect(latest().byteHash).toBe("raw-saved"));
    act(() => {
      useAppStore.getState().updateTabContent("file.txt", "newer edits");
      useAppStore.getState().addFileChange({ path: "file.txt", event: "change", timestamp: 1 });
    });
    await waitFor(() => expect(latest().externalChanged).toBe(true));
    expect(latest()).toMatchObject({ content: "newer edits", original: baseTab.content, byteHash: "raw-saved" });
  });

  it("reconciles a save-time watcher against the renamed buffer's current resource", async () => {
    const write = deferred<object>(); mocks.write.mockReturnValue(write.promise);
    mocks.read.mockResolvedValue({ path: "renamed.txt", content: "external disk", encoding: "gbk", byte_hash: "external-bytes", content_hash: "external-hash" });
    mount(); await choose("save", "gbk"); await waitFor(() => expect(mocks.write).toHaveBeenCalledTimes(1));
    act(() => {
      useAppStore.getState().updateTabContent("file.txt", "newer edits");
      useAppStore.getState().addFileChange({ path: "file.txt", event: "change", timestamp: 1 });
    });
    act(() => useAppStore.getState().renameEditorPath("file.txt", "renamed.txt", ROOT));
    await act(async () => write.resolve(saved("gbk", "中文 ?", "saved")));
    await waitFor(() => expect(mocks.read).toHaveBeenCalledTimes(1));
    expect(mocks.read).toHaveBeenCalledWith("renamed.txt", ROOT, undefined,
      expect.objectContaining({ path_uri: "file:///workspace/encoding/renamed.txt" }), "gbk");
    expect(latest()).toMatchObject({ path: "renamed.txt", content: "newer edits", original: baseTab.content, byteHash: "raw-saved", externalChanged: true });
  });

  it("retires a deferred watcher after an owner A to B to A transition", async () => {
    const write = deferred<object>(); mocks.write.mockReturnValue(write.promise); mount();
    await choose("save", "gbk"); await waitFor(() => expect(mocks.write).toHaveBeenCalledTimes(1));
    act(() => useAppStore.getState().addFileChange({ path: "file.txt", event: "change", timestamp: 1 }));
    act(() => {
      useAppStore.setState({ conversationId: "another-owner" });
      useAppStore.setState({ conversationId: "encoding-conversation" });
    });
    await act(async () => write.resolve(saved("gbk", "中文 ?", "saved")));
    expect(mocks.read).not.toHaveBeenCalled();
    expect(latest()).toMatchObject({ content: baseTab.content, byteHash: "raw-saved" });
  });

  it("writes a clean buffer with a selected codec and preserves its lossy text with the actual disk hashes", async () => {
    mocks.write.mockResolvedValue(saved("gbk", "中文 ?", "gbk")); mount();
    await choose("save", "gbk");
    await waitFor(() => expect(latest().diskEncoding).toBe("gbk"));
    expect(mocks.write).toHaveBeenCalledWith("file.txt", "semantic-original", "中文 😀", ROOT, expect.anything(),
      { encoding: "gbk", sourceEncoding: "utf8", expectedByteHash: "raw-original" });
    expect(latest()).toMatchObject({ content: "中文 😀", original: "中文 😀", encoding: "gbk", encodingDirty: false,
      contentHash: "semantic-gbk", byteHash: "raw-gbk", diskContent: "中文 ?" });
    act(() => useAppStore.getState().updateTabContent("file.txt", "中文 😀!"));
    mocks.write.mockResolvedValue(saved("gbk", "中文 ?!", "gbk-next"));
    await choose("save", "gbk");
    await waitFor(() => expect(mocks.write).toHaveBeenCalledTimes(2));
    expect(mocks.write.mock.calls[1]).toEqual(["file.txt", "semantic-gbk", "中文 😀!", ROOT, expect.anything(),
      { encoding: "gbk", sourceEncoding: "gbk", expectedByteHash: "raw-gbk" }]);
  });
  it("retains pending encoding and buffer when byte CAS rejects conversion", async () => {
    mocks.write.mockResolvedValue({ ok: false, conflict: true, actualByteHash: "external", message: "changed" }); mount();
    await choose("save", "gb18030");
    await waitFor(() => expect(latest().externalChanged).toBe(true));
    expect(latest()).toMatchObject({ encoding: "gb18030", encodingDirty: true, diskEncoding: "utf8", byteHash: "raw-original", content: "中文 😀" });
  });
  it("does not read or change metadata after cancelling a dirty reopen", async () => {
    mocks.confirm.mockResolvedValue(false); mount({ content: "unsaved" });
    await choose("reopen", "gbk"); await waitFor(() => expect(mocks.confirm).toHaveBeenCalled());
    expect(mocks.read).not.toHaveBeenCalled(); expect(latest()).toMatchObject({ content: "unsaved", encoding: "utf8", byteHash: "raw-original" });
  });
  it("discards confirmed edits and adopts the decoder response and raw baseline", async () => {
    mocks.confirm.mockResolvedValue(true); mocks.read.mockResolvedValue({ path: "file.txt", content: "正确", encoding: "gbk", byte_hash: "raw-gbk", content_hash: "semantic-gbk" });
    mount({ content: "unsaved", encodingDirty: true }); await choose("reopen", "gbk");
    await waitFor(() => expect(latest().content).toBe("正确"));
    expect(mocks.read).toHaveBeenCalledWith("file.txt", ROOT, undefined, expect.anything(), "gbk");
    expect(latest()).toMatchObject({ original: "正确", encoding: "gbk", diskEncoding: "gbk", byteHash: "raw-gbk", encodingDirty: false });
  });
  it("fences edits authored while the discard confirmation is pending", async () => {
    const confirm = deferred<boolean>(); mocks.confirm.mockReturnValue(confirm.promise); mount({ content: "unsaved" });
    await choose("reopen", "gbk"); await waitFor(() => expect(mocks.confirm).toHaveBeenCalled());
    act(() => useAppStore.getState().updateTabContent("file.txt", "newer edits"));
    await act(async () => confirm.resolve(true)); expect(mocks.read).not.toHaveBeenCalled(); expect(latest().content).toBe("newer edits");
  });
  it("fences edits authored during an asynchronous reopen read", async () => {
    const read = deferred<object>(); mocks.read.mockReturnValue(read.promise); mount(); await choose("reopen", "gbk");
    await waitFor(() => expect(mocks.read).toHaveBeenCalled()); act(() => useAppStore.getState().updateTabContent("file.txt", "newer edits"));
    await act(async () => read.resolve({ path: "file.txt", content: "old result", encoding: "gbk", content_hash: "old" }));
    expect(latest()).toMatchObject({ content: "newer edits", encoding: "utf8", byteHash: "raw-original" });
  });
  it("queues a later codec even if the buffer text is unchanged, then uses the first ACK as its source", async () => {
    const first = deferred<object>(); mocks.write.mockReturnValueOnce(first.promise).mockResolvedValueOnce(saved("gb18030", "中文 😀", "second")); mount();
    await choose("save", "gbk"); await waitFor(() => expect(mocks.write).toHaveBeenCalledTimes(1));
    await choose("save", "gb18030"); expect(latest()).toMatchObject({ encoding: "gb18030", encodingDirty: true, encodingVersion: 2 });
    await act(async () => first.resolve(saved("gbk", "中文 ?", "first")));
    await waitFor(() => expect(latest().encodingDirty).toBe(false));
    expect(mocks.write.mock.calls[1]).toEqual(["file.txt", "semantic-first", "中文 😀", ROOT, expect.anything(),
      { encoding: "gb18030", sourceEncoding: "gbk", expectedByteHash: "raw-first" }]);
    expect(latest()).toMatchObject({ encoding: "gb18030", diskEncoding: "gb18030", byteHash: "raw-second", content: "中文 😀" });
  });
  it("retains later text edits after an encoding save ACK", async () => {
    const write = deferred<object>(); mocks.write.mockReturnValue(write.promise); mount(); await choose("save", "gbk");
    await waitFor(() => expect(mocks.write).toHaveBeenCalled()); act(() => useAppStore.getState().updateTabContent("file.txt", "newer edits"));
    await act(async () => write.resolve(saved("gbk", "中文 ?", "saved")));
    expect(latest()).toMatchObject({ content: "newer edits", original: "中文 😀", byteHash: "raw-saved", encodingDirty: false });
  });
  it("acknowledges a renamed buffer at its current path and preserves the moved resource owner", async () => {
    const write = deferred<object>(); mocks.write.mockReturnValue(write.promise); mount(); await choose("save", "gbk");
    await waitFor(() => expect(mocks.write).toHaveBeenCalled());
    act(() => useAppStore.getState().renameEditorPath("file.txt", "renamed.txt", ROOT));
    await act(async () => write.resolve(saved("gbk", "中文 ?", "renamed")));
    expect(latest()).toMatchObject({ path: "renamed.txt", byteHash: "raw-renamed", diskEncoding: "gbk", encodingDirty: false,
      workspaceOwner: { path_uri: "file:///workspace/encoding/renamed.txt" } });
  });
  it("rejects an ACK whose environment owner changed", async () => {
    const write = deferred<object>(); mocks.write.mockReturnValue(write.promise); mount(); await choose("save", "gbk");
    await waitFor(() => expect(mocks.write).toHaveBeenCalled());
    act(() => useAppStore.setState({ editorTabs: [{ ...latest(), workspaceOwner: { ...latest().workspaceOwner!, environment_id: "other-host" } }] }));
    await act(async () => write.resolve(saved("gbk", "中文 ?", "stale")));
    expect(latest()).toMatchObject({ encodingDirty: true, diskEncoding: "utf8", byteHash: "raw-original", workspaceOwner: { environment_id: "other-host" } });
  });
  it("does not replay a queued codec choice against an owner whose first ACK was rejected", async () => {
    const write = deferred<object>(); mocks.write.mockReturnValueOnce(write.promise).mockResolvedValue(saved("gb18030", "other-host result", "unexpected"));
    mount(); await choose("save", "gbk"); await waitFor(() => expect(mocks.write).toHaveBeenCalledTimes(1));
    await choose("save", "gb18030");
    act(() => useAppStore.setState({ editorTabs: [{ ...latest(), workspaceOwner: { ...latest().workspaceOwner!, environment_id: "other-host" } }] }));
    await act(async () => write.resolve(saved("gbk", "中文 ?", "stale")));
    expect(mocks.write).toHaveBeenCalledTimes(1);
    expect(latest()).toMatchObject({ encoding: "gb18030", encodingDirty: true, diskEncoding: "utf8", byteHash: "raw-original" });
  });
  it("rejects an old save ACK after a newer decoder reload epoch", async () => {
    const write = deferred<object>(); mocks.write.mockReturnValue(write.promise); mocks.confirm.mockResolvedValue(true);
    mocks.read.mockResolvedValue({ path: "file.txt", content: "newly reopened", encoding: "gb18030", byte_hash: "raw-reopened", content_hash: "semantic-reopened" });
    mount(); await choose("save", "gbk"); await waitFor(() => expect(mocks.write).toHaveBeenCalled());
    await choose("reopen", "gb18030"); await waitFor(() => expect(latest().content).toBe("newly reopened"));
    await act(async () => write.resolve(saved("gbk", "中文 ?", "stale")));
    expect(latest()).toMatchObject({ encoding: "gb18030", diskEncoding: "gb18030", byteHash: "raw-reopened", content: "newly reopened" });
  });
  it("acknowledges a hidden workspace without modifying the visible workspace", async () => {
    const write = deferred<object>(); mocks.write.mockReturnValue(write.promise); mount(); await choose("save", "gbk");
    await waitFor(() => expect(mocks.write).toHaveBeenCalled());
    cacheEditorStateForWorkspace(ROOT, [latest()], "file.txt", "file.txt");
    act(() => useAppStore.setState({ workingDirectory: "/other-workspace", editorTabs: [], activeTabPath: null, activeEditorPath: null }));
    await act(async () => write.resolve(saved("gbk", "中文 ?", "hidden")));
    expect(useAppStore.getState().editorTabs).toEqual([]);
    expect(editorStateForWorkspace(ROOT).editorTabs[0]).toMatchObject({ encoding: "gbk", byteHash: "raw-hidden", encodingDirty: false, content: "中文 😀" });
  });
});
