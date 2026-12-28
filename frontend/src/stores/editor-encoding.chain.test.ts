/* @vitest-environment jsdom */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { useAppStore } from "./index";
import type { EditorTab } from "./types";
import { flushEditorDrafts, loadEditorDrafts, resetEditorDraftStorageForTests } from "./editor-drafts";
import { cacheEditorStateForWorkspace, clearEditorWorkspaceBufferCacheForTests, dirtyEditorFiles, persistEditorTabs, restoreWorkspaceEditorDrafts } from "./shared-helpers";

const ROOT = "/workspace/encoding-drafts";
const tab = (): EditorTab => ({ id: "encoding-draft", path: "text.txt", content: "中文 😀", original: "中文 😀", loading: false,
  encoding: "utf8", diskEncoding: "utf8", contentHash: "semantic-utf8", byteHash: "raw-utf8", diskContent: "中文 😀" });
const active = () => useAppStore.getState().editorTabs[0];
beforeEach(async () => {
  window.__MINICODE_RUNTIME__ = { windowOwnerId: "primary" }; localStorage.clear();
  await flushEditorDrafts(); await resetEditorDraftStorageForTests(); clearEditorWorkspaceBufferCacheForTests();
  useAppStore.setState({ workingDirectory: ROOT, editorTabs: [tab()], activeTabPath: "text.txt", activeEditorPath: "text.txt" });
});
afterEach(async () => { await flushEditorDrafts(); });
const restart = async () => {
  await flushEditorDrafts(); await resetEditorDraftStorageForTests(true); clearEditorWorkspaceBufferCacheForTests();
  const restored = await restoreWorkspaceEditorDrafts(ROOT);
  useAppStore.setState({ editorTabs: restored }); return restored;
};
describe("encoding drafts and acknowledgements", () => {
  it("cold restores an encoding-only draft and reports it across hidden workspaces", async () => {
    useAppStore.getState().setEditorTabEncoding("text.txt", "gbk");
    expect(dirtyEditorFiles(useAppStore.getState())).toEqual([`${ROOT}/text.txt`]);
    cacheEditorStateForWorkspace(ROOT, [active()], "text.txt", "text.txt");
    expect(dirtyEditorFiles({ workingDirectory: "/other", editorTabs: [] })).toEqual([`${ROOT}/text.txt`]);
    const restored = await restart();
    expect(restored[0]).toMatchObject({ content: "中文 😀", original: "中文 😀", encoding: "gbk", diskEncoding: "utf8",
      encodingDirty: true, encodingVersion: 1, byteHash: "raw-utf8", draftRestorePending: true });
    useAppStore.getState().markTabLoaded("text.txt", "中文 😀", undefined, "semantic-utf8", { encoding: "utf8", byteHash: "raw-utf8" });
    expect(active()).toMatchObject({ encoding: "gbk", diskEncoding: "utf8", encodingDirty: true, externalChanged: false, byteHash: "raw-utf8" });
  });
  it("keeps the stale draft byte baseline when disk changed during shutdown", async () => {
    useAppStore.getState().setEditorTabEncoding("text.txt", "gbk"); await restart();
    useAppStore.getState().markTabLoaded("text.txt", "中文 😀", undefined, "semantic-utf8", { encoding: "utf8bom", byteHash: "raw-bom-external" });
    expect(active()).toMatchObject({ content: "中文 😀", encoding: "gbk", encodingDirty: true, byteHash: "raw-utf8",
      diskEncoding: "utf8", externalChanged: true });
  });
  it("retains a later codec choice when an earlier save ACK arrives", () => {
    useAppStore.getState().setEditorTabEncoding("text.txt", "gbk");
    useAppStore.getState().setEditorTabEncoding("text.txt", "gb18030");
    useAppStore.getState().markTabSaved("text.txt", "中文 😀", "semantic-gbk", 7, ROOT, undefined,
      { encoding: "gbk", encodingVersion: 1, byteHash: "raw-gbk", diskContent: "中文 ?" });
    expect(active()).toMatchObject({ encoding: "gb18030", encodingDirty: true, diskEncoding: "gbk", byteHash: "raw-gbk", contentHash: "semantic-gbk" });
  });
  it("persists the selected codec for a clean saved file without preserving its buffer as a dirty draft", async () => {
    useAppStore.getState().setEditorTabEncoding("text.txt", "gbk");
    useAppStore.getState().markTabSaved("text.txt", "中文 😀", "semantic-gbk", 7, ROOT, undefined,
      { encoding: "gbk", encodingVersion: 1, byteHash: "raw-gbk", diskContent: "中文 ?" });
    persistEditorTabs([active()], ROOT, useAppStore.getState());
    await flushEditorDrafts();
    expect((await loadEditorDrafts(ROOT, [], "unused")).size).toBe(0);
    expect((await restart())[0]).toMatchObject({ encoding: "gbk", content: "", loading: true });
  });
});
