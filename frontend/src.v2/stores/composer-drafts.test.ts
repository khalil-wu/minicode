/* @vitest-environment jsdom */
import { File as NativeFile } from "node:buffer";
import { IDBFactory } from "fake-indexeddb";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AppStore, ComposerAttachment } from "./types";

type Storage = typeof import("./composer-drafts");
const renderers: Storage[] = [];
const setOwner = (windowOwnerId: string) => { window.__MINICODE_RUNTIME__ = { windowOwnerId }; };
const renderer = async (owner: string) => {
  setOwner(owner);
  vi.resetModules();
  const storage = await import("./composer-drafts");
  renderers.push(storage);
  return storage;
};
const state = (patch: Partial<AppStore> = {}): AppStore => ({
  draft: "", attachments: [], quotedMessage: null, selectedMentions: [], selectedSkills: [], allowedRemoteImageDomains: [],
  conversationId: null, workingDirectory: "C:/draft-project", conversations: [], workspaceComposerDrafts: {},
  activeConversationDraftId: null, conversationDrafts: {}, homeConversationDraftIds: {},
  conversationWorkbenchStates: {}, sideChats: {}, retainedComposerInputs: {}, ...patch,
} as AppStore);
const attachment = (id: string, file: File, status: ComposerAttachment["status"] = "uploading"): ComposerAttachment => ({
  id, name: file.name, type: file.type, size: file.size, status, localFile: file,
});
const save = async (storage: Storage, snapshot: AppStore, revision = 1) => {
  storage.persistComposerDrafts(storage.collectComposerDrafts(snapshot, revision));
  await storage.flushComposerDrafts();
};

beforeEach(() => {
  vi.stubGlobal("indexedDB", new IDBFactory());
  vi.stubGlobal("File", NativeFile);
});
afterEach(async () => {
  vi.restoreAllMocks();
  for (const storage of renderers.splice(0)) await storage.resetComposerDraftStorageForTests(true);
  vi.unstubAllGlobals();
  delete window.__MINICODE_RUNTIME__;
});

describe("durable owned composer drafts", () => {
  it("excludes temporary workbench, retained and side inputs before serializing files or restoring a window", async () => {
    const first = await renderer("temporary-window");
    const secret = { ...first.emptyComposerDraft(), draft: "private", attachments: [attachment("private-file", new File(["bytes"], "private.txt"))] };
    const snapshot = state({ ...secret, conversationId: "private-thread",
      conversations: [{ id: "private-thread", title: "private", updatedAt: "now", ephemeral: true }],
      conversationWorkbenchStates: { "private-thread": secret, ordinary: { ...first.emptyComposerDraft(), draft: "normal" } } as never,
      sideChats: { side: { id: "side", parentConversationId: "private-thread", messages: [], ...secret } } as never,
      retainedComposerInputs: { retry: { owner: { kind: "conversation", id: "private-thread", workspaceRoot: "" },
        draft: secret, comments: [], message: { id: "retry", content: "private", role: "user", timestamp: 1, artifacts: [] } } },
    });
    const collected = first.collectComposerDrafts(snapshot, 1);
    expect(collected.files.size).toBe(0);
    first.persistComposerDrafts(collected);
    await first.flushComposerDrafts();
    await first.resetComposerDraftStorageForTests(true);
    const cold = await renderer("temporary-window");
    expect((await cold.loadComposerDrafts()).map(item => [item.owner.id, item.draft.draft])).toEqual([["ordinary", "normal"]]);
  });

  it("cold reopens native permission capture as interrupted while keeping completed native bytes retryable", async () => {
    const first = await renderer("native-window");
    const file = new File([new Uint8Array([0, 127, 255])], "captured.png", { type: "image/png" });
    await save(first, state({ conversationId: "capture-owner", draft: "Keep authored text", attachments: [
      { id: "awaiting-capture", captureId: "awaiting-capture", capturePhase: "permissionRequired", name: "Browser",
        type: "image/png", size: 0, status: "uploading", uploadPhase: "processing" },
      { ...attachment("captured-upload", file), captureId: "captured-upload", appshotContext: {
        processId: 101, windowNumber: 22, appName: "Browser", bundleIdentifier: "fixture.browser", windowTitle: "Original",
        axTree: "Original accessible text", imageName: "captured.png", imageDataUrl: "data:image/png;base64,AH//" } },
    ] }));
    await first.resetComposerDraftStorageForTests(true);
    const cold = await renderer("native-window");
    const recovered = (await cold.loadComposerDrafts())[0].draft;
    expect(recovered.draft).toBe("Keep authored text");
    expect(recovered.attachments[0]).toMatchObject({ status: "error", error: "应用快照已中断，请重新截取。" });
    expect(recovered.attachments[0].capturePhase).toBeUndefined(); expect(recovered.attachments[0].localFile).toBeUndefined();
    expect(recovered.attachments[1]).toMatchObject({ status: "error", error: "上传已中断，可点击重试。", appshotContext: { axTree: "Original accessible text" } });
    expect(new Uint8Array(await recovered.attachments[1].localFile!.arrayBuffer())).toEqual(new Uint8Array([0, 127, 255]));
  });

  it("writes only the edited owner while retaining dormant rich drafts and original attachment bytes on cold reopen", async () => {
    const storage = await renderer("incremental-window");
    const hiddenFile = new File([new Uint8Array([0, 127, 255])], "hidden.bin", { lastModified: 42 });
    const workbenches = Object.fromEntries(Array.from({ length: 100 }, (_, index) => [`hidden-${index}`, {
      ...state(), draft: `Unsent ${index}: ` + "保持未发送内容 ".repeat(500),
      ...(index === 0 ? { attachments: [attachment("hidden-file", hiddenFile)],
        richDraft: { markdown: "**hidden**", plainTextMode: false, document: { type: "doc", content: [] } } } : {}),
    }]));
    const initial = state({ conversationId: "active", draft: "a", conversationWorkbenchStates: workbenches as never });
    await save(storage, initial);
    const writes = vi.spyOn(IDBObjectStore.prototype, "put");
    await save(storage, { ...initial, draft: "ab" }, 2);
    const writtenDrafts = writes.mock.calls.filter((_, index) => writes.mock.contexts[index].name === "drafts");
    expect(writtenDrafts.map(([record]) => record.owner.id)).toEqual(["active"]);
    expect(writes.mock.contexts.filter(store => store.name === "files")).toHaveLength(0);
    await storage.resetComposerDraftStorageForTests(true);
    const cold = await renderer("incremental-window");
    const recovered = await cold.loadComposerDrafts();
    expect(recovered).toHaveLength(101);
    expect(recovered.find(record => record.owner.id === "active")!.draft.draft).toBe("ab");
    for (let index = 0; index < 100; index++) {
      expect(recovered.find(record => record.owner.id === `hidden-${index}`)!.draft.draft).toBe(workbenches[`hidden-${index}`].draft);
    }
    const hidden = recovered.find(record => record.owner.id === "hidden-0")!.draft;
    expect(hidden.richDraft).toEqual(workbenches["hidden-0"].richDraft);
    expect(new Uint8Array(await hidden.attachments[0].localFile!.arrayBuffer())).toEqual(new Uint8Array([0, 127, 255]));
  });

  it("cold reopens an interrupted remote import without copying bytes or losing its original source", async () => {
    const first = await renderer("remote-window");
    await save(first, state({ conversationId: "remote-owner", workingDirectory: "/srv/project", draft: "keep remote draft",
      attachments: [{ id: "remote-file", name: "报告.txt", type: "application/octet-stream", size: 0, status: "uploading",
        remoteSourcePath: "/outside/报告.txt", workspaceRoot: "/srv/project", conversationId: "remote-owner" }] }));
    await first.resetComposerDraftStorageForTests(true);
    const cold = await renderer("remote-window");
    const recovered = (await cold.loadComposerDrafts())[0];
    expect(recovered.owner.id).toBe("remote-owner");
    expect(recovered.draft).toMatchObject({ draft: "keep remote draft", attachments: [{ id: "remote-file", status: "error",
      remoteSourcePath: "/outside/报告.txt", workspaceRoot: "/srv/project", conversationId: "remote-owner", error: "上传已中断，可点击重试。" }] });
    expect(recovered.draft.attachments[0].localFile).toBeUndefined();
    expect(recovered.draft.attachments[0].dataUrl).toBeUndefined();
  });
  it("cold reopens structured drafts for the active conversation, hidden workspace and side chat without changing ownership", async () => {
    const first = await renderer("rich-window");
    const rich = { markdown: "**keep**", plainTextMode: false,
      document: { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "keep", marks: [{ type: "strong" }] }] }] } };
    const hidden = { ...state(), draft: "**hidden**", richDraft: { ...rich, markdown: "**hidden**",
      document: { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "hidden", marks: [{ type: "strong" }] }] }] } } };
    await save(first, state({ conversationId: "rich-main", draft: rich.markdown, richDraft: rich,
      workspaceComposerDrafts: { "c:/hidden": hidden }, sideChats: { side: { id: "side", draft: rich.markdown, richDraft: rich, messages: [], isStreaming: false } } }));
    await first.resetComposerDraftStorageForTests(true);
    const cold = await renderer("rich-window");
    const records = await cold.loadComposerDrafts();
    expect(records.find(record => record.owner.id === "rich-main")!.draft.richDraft).toEqual(rich);
    expect(records.find(record => record.owner.id === "c:/hidden")!.draft.richDraft).toEqual(hidden.richDraft);
    expect(records.find(record => record.owner.kind === "side")!.draft.richDraft).toEqual(rich);
    expect(records.every(record => record.windowOwnerId === "rich-window")).toBe(true);
  });
  it("cold reopens original file bytes, all draft metadata and an interrupted upload as retryable", async () => {
    const first = await renderer("primary");
    const bytes = new Uint8Array([0, 1, 127, 128, 255, 10]);
    const file = new File([bytes], "未完成.bin", { type: "application/octet-stream", lastModified: 123456 });
    const snapshot = state({ draft: "未发送的正文", goalMode: true, attachments: [attachment("binary-file", file)],
      quotedMessage: { id: "quoted", content: "保留引用", role: "assistant" },
      selectedMentions: [{ kind: "file", name: "a.ts", path: "a.ts" }],
      selectedSkills: [{ kind: "skill", path: "SKILL.md", name: "retained" }],
      allowedRemoteImageDomains: ["example.test"] });
    await save(first, snapshot);
    await first.resetComposerDraftStorageForTests(true);
    const cold = await renderer("primary");
    const recovered = (await cold.loadComposerDrafts())[0].draft;
    expect(recovered).toMatchObject({ draft: snapshot.draft, goalMode: true, quotedMessage: snapshot.quotedMessage,
      selectedMentions: snapshot.selectedMentions, selectedSkills: snapshot.selectedSkills, allowedRemoteImageDomains: ["example.test"] });
    expect(recovered.attachments[0]).toMatchObject({ status: "error", error: "上传已中断，可点击重试。" });
    const reopened = recovered.attachments[0].localFile!;
    expect(reopened).toMatchObject({ name: file.name, type: file.type, lastModified: file.lastModified });
    expect(new Uint8Array(await reopened.arrayBuffer())).toEqual(bytes);
  });

  it("reads only files referenced by this window while the same owner remains independent in another window", async () => {
    const primary = await renderer("primary");
    await save(primary, state({ conversationId: "same-thread", draft: "primary draft",
      attachments: [attachment("primary-file", new File(["primary bytes"], "primary.txt"))] }));
    const secondary = await renderer("secondary-1");
    await save(secondary, state({ conversationId: "same-thread", draft: "secondary draft",
      attachments: [attachment("secondary-file", new File(["secondary bytes"], "secondary.txt"))] }));
    const reads = vi.spyOn(IDBObjectStore.prototype, "get");
    setOwner("primary");
    const recovered = await primary.loadComposerDrafts();
    expect(recovered.map(record => record.draft.draft)).toEqual(["primary draft"]);
    expect(await recovered[0].draft.attachments[0].localFile!.text()).toBe("primary bytes");
    expect(reads.mock.calls.filter((_, index) => reads.mock.contexts[index].name === "files").map(([key]) => key)).toEqual(["primary-file"]);
    reads.mockClear();
    setOwner("secondary-1");
    expect((await secondary.loadComposerDrafts()).map(record => record.draft.draft)).toEqual(["secondary draft"]);
    expect(reads.mock.calls.filter((_, index) => reads.mock.contexts[index].name === "files").map(([key]) => key)).toEqual(["secondary-file"]);
  });

  it.each(["workspace", "conversation"] as const)("a live empty %s draft removes its stale cached record and file", async kind => {
    const storage = await renderer("primary");
    const id = kind === "conversation" ? "active-thread" : "c:/draft-project";
    const cached = { ...storage.emptyComposerDraft(), draft: "stale cached input",
      attachments: [attachment("stale-file", new File(["old bytes"], "old.txt"))] };
    const active = state({ ...(kind === "conversation" ? { conversationId: id } : {}), ...cached });
    await save(storage, active);
    const empty = state(kind === "conversation" ? { conversationId: id, conversationWorkbenchStates: { [id]: cached as never } }
      : { workspaceComposerDrafts: { [id]: cached } });
    await save(storage, empty, 2);
    await storage.resetComposerDraftStorageForTests(true);
    expect(await storage.loadComposerDrafts()).toEqual([]);
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open("minicode-composer-drafts", 1);
      request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error);
    });
    const count = db.transaction("files").objectStore("files").count();
    expect(await new Promise<number>((resolve, reject) => { count.onsuccess = () => resolve(count.result); count.onerror = () => reject(count.error); })).toBe(0);
    db.close();
  });

  it("an explicit deletion cannot be resurrected by snapshots captured in two dormant windows", async () => {
    const primary = await renderer("primary");
    const primaryState = state({ conversationId: "deleted-thread", draft: "old primary",
      attachments: [attachment("deleted-primary-file", new File(["primary"], "p.txt"))] });
    const oldPrimary = primary.collectComposerDrafts(primaryState, 3);
    await save(primary, primaryState);
    const secondary = await renderer("secondary-1");
    const secondaryState = state({ conversationId: "deleted-thread", draft: "old secondary",
      attachments: [attachment("deleted-secondary-file", new File(["secondary"], "s.txt"))] });
    const oldSecondary = secondary.collectComposerDrafts(secondaryState, 3);
    await save(secondary, secondaryState);
    await primary.deleteConversationComposerDrafts("deleted-thread");
    primary.persistComposerDrafts(oldPrimary);
    secondary.persistComposerDrafts(oldSecondary);
    await Promise.all([primary.flushComposerDrafts(), secondary.flushComposerDrafts()]);
    setOwner("primary"); expect(await primary.loadComposerDrafts()).toEqual([]);
    setOwner("secondary-1"); expect(await secondary.loadComposerDrafts()).toEqual([]);
  });

  it("retains a failed commit and its previous durable bytes until a genuine flush retry commits", async () => {
    const storage = await renderer("primary");
    await save(storage, state({ draft: "previous durable input" }));
    const status = vi.fn(); storage.watchComposerDraftStorage(status);
    const put = IDBObjectStore.prototype.put;
    const failure = vi.spyOn(IDBObjectStore.prototype, "put").mockImplementation(function (...args) {
      const request = put.apply(this, args);
      if (this.name === "drafts") this.add(args[0]);
      return request;
    });
    storage.persistComposerDrafts(storage.collectComposerDrafts(state({ draft: "last authored input" }), 2));
    await expect(storage.flushComposerDrafts()).rejects.toMatchObject({ name: "ConstraintError" });
    expect(storage.hasPendingComposerDrafts()).toBe(true);
    expect(status.mock.lastCall?.[0]).toMatchObject({ pending: true, revision: 1, error: expect.any(String) });
    expect((await storage.loadComposerDrafts())[0].draft.draft).toBe("previous durable input");
    failure.mockRestore();
    await storage.flushComposerDrafts();
    expect(storage.hasPendingComposerDrafts()).toBe(false);
    expect((await storage.loadComposerDrafts())[0].draft.draft).toBe("last authored input");
    expect(status.mock.lastCall?.[0]).toEqual({ pending: false, revision: 2, error: null });
  });

  it("keeps a failed deletion visible through later snapshots and retries its authorised tombstone after space is released", async () => {
    const storage = await renderer("primary");
    await save(storage, state({ conversationId: "deleted-thread", draft: "already deleted by backend" }));
    const status = vi.fn(); storage.watchComposerDraftStorage(status);
    const put = IDBObjectStore.prototype.put;
    const failure = vi.spyOn(IDBObjectStore.prototype, "put").mockImplementation(function (...args) {
      if (this.name === "deletedConversations") throw new DOMException("Disk is full", "QuotaExceededError");
      return put.apply(this, args);
    });
    await expect(storage.deleteConversationComposerDrafts("deleted-thread")).rejects.toMatchObject({ name: "QuotaExceededError" });
    await expect(save(storage, state({ draft: "new workspace input" }), 2)).rejects.toMatchObject({ name: "QuotaExceededError" });
    expect(status.mock.lastCall?.[0]).toMatchObject({ pending: true, error: expect.stringContaining("Disk is full") });
    expect(storage.hasPendingComposerDrafts()).toBe(true);
    failure.mockRestore();
    const retry = storage.flushComposerDrafts();
    expect(status.mock.lastCall?.[0]).toMatchObject({ pending: true, error: expect.stringContaining("Disk is full") });
    await retry;
    expect(status.mock.lastCall?.[0]).toEqual({ pending: false, revision: 2, error: null });
    expect((await storage.loadComposerDrafts()).map(record => record.draft.draft)).toEqual(["new workspace input"]);
    storage.persistComposerDrafts(storage.collectComposerDrafts(state({ conversationId: "deleted-thread", draft: "late dormant snapshot" }), 3));
    await storage.flushComposerDrafts();
    expect(await storage.loadComposerDrafts()).toEqual([]);
  });


  it("keeps an empty direct conversation owner's Code mode in the existing database without inventing a context or authored input", async () => {
    const first = await renderer("direct-mode-window");
    const direct = state({ appMode: "code", conversationId: "direct-owner", workingDirectory: "", composerDraftsReady: true });
    expect(first.hasComposerDraft(direct)).toBe(false);
    expect(first.composerDraftOf(direct)).not.toHaveProperty("appMode");
    await save(first, direct);
    await first.resetComposerDraftStorageForTests(true);
    const cold = await renderer("direct-mode-window");
    const records = await cold.loadComposerDrafts();
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ windowOwnerId: "direct-mode-window", owner: { kind: "conversation", id: "direct-owner", workspaceRoot: "" }, appMode: "code" });
    expect(records[0].draftContext).toBeUndefined();
    expect(cold.hasComposerDraft(records[0].draft)).toBe(false);
    expect(cold.recoveredComposerAppMode(records[0])).toBe("code");
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open("minicode-composer-drafts", 1);
      request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error);
    });
    expect(db.version).toBe(1);
    expect(Array.from(db.objectStoreNames)).toEqual(["deletedConversations", "drafts", "files"]);
    db.close();
  });

  it("an explicit empty Code to cowork selection removes its mode-only row despite a dormant copy", async () => {
    const storage = await renderer("empty-mode-window");
    const code = state({ appMode: "code", conversationId: "direct-owner" });
    await save(storage, code);
    await save(storage, state({ appMode: "cowork", conversationId: "direct-owner",
      conversationWorkbenchStates: { "direct-owner": storage.emptyComposerDraft() as never } }), 2);
    await storage.resetComposerDraftStorageForTests(true);
    expect(await storage.loadComposerDrafts()).toEqual([]);
  });

  it("captures current mode into the real context and prefers that context over conflicting fallback metadata", async () => {
    const storage = await renderer("context-mode-window");
    const context = { id: "real-draft", appMode: "cowork", workspaceRoot: "C:/draft-project", adopted: true, conversationId: "real-owner" };
    await save(storage, state({ appMode: "code", conversationId: "real-owner", conversationDrafts: { "real-draft": context as never } }));
    const record = (await storage.loadComposerDrafts())[0];
    expect(record.owner).toMatchObject({ kind: "conversation", id: "real-owner" });
    expect(record.draftContext).toMatchObject({ id: "real-draft", appMode: "code", conversationId: "real-owner" });
    expect(storage.recoveredComposerAppMode({ ...record, appMode: "cowork" })).toBe("code");
    expect(storage.recoveredComposerAppMode({ ...record, appMode: "cowork",
      draftContext: { ...record.draftContext!, conversationId: "another-owner" } })).toBe("cowork");
  });

  it.each([undefined, null, "invented-mode", 0, {}])("ignores missing or corrupt mode metadata without replacing valid authored data: %j", async invalidMode => {
    const storage = await renderer("old-mode-window");
    const original = state({ conversationId: "old-owner", draft: "old schema authored body",
      attachments: [attachment("original-file", new File([new Uint8Array([0, 128, 255])], "original.bin"), "ready")] });
    await save(storage, original);
    const record = (await storage.loadComposerDrafts())[0];
    expect(storage.recoveredComposerAppMode({ ...record, appMode: invalidMode as never })).toBeUndefined();
    expect(storage.recoveredComposerAppMode({ ...record, appMode: invalidMode as never,
      draftContext: { id: "corrupt-context", appMode: invalidMode } as never })).toBeUndefined();
    expect(record.draft.draft).toBe(original.draft);
    expect(new Uint8Array(await record.draft.attachments[0].localFile!.arrayBuffer())).toEqual(new Uint8Array([0, 128, 255]));
    expect(storage.recoveredComposerAppMode({ ...record, appMode: "chat" })).toBe("chat");
  });

  it("retains only the matching pending recovery mode while storing the original body and File bytes once", async () => {
    const storage = await renderer("pending-mode-window");
    const file = new File([new Uint8Array([0, 128, 255])], "pending.bin", { lastModified: 42 });
    const context = { id: "adopted", appMode: "cowork", workspaceRoot: "C:/draft-project", adopted: true, conversationId: "owner-A" };
    const pending = state({ appMode: "cowork", activeConversationDraftId: "adopted", conversationDrafts: { adopted: context as never },
      pendingConversationSwitchId: "owner-A", draft: "pending original body", attachments: [attachment("pending-file", file, "ready")] });
    storage.persistComposerDrafts(storage.collectComposerDrafts(pending, 1, { conversationId: "owner-A", draftId: null, appMode: "code" }));
    await storage.flushComposerDrafts();
    const records = await storage.loadComposerDrafts();
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ owner: { kind: "conversation", id: "owner-A" }, appMode: "code", draftContext: { id: "adopted", appMode: "code" } });
    expect(records[0].draft.draft).toBe(pending.draft);
    expect(new Uint8Array(await records[0].draft.attachments[0].localFile!.arrayBuffer())).toEqual(new Uint8Array([0, 128, 255]));
    const other = storage.collectComposerDrafts(state({ appMode: "cowork", conversationId: "owner-B", draft: "B body" }), 2,
      { conversationId: "owner-A", draftId: null, appMode: "code" });
    const ownerB = [...other.records.values()].find(record => record.owner.id === "owner-B")!;
    expect(ownerB.appMode).toBe("cowork");
    expect(ownerB.draft.draft).toBe("B body");
  });

  it("keeps a loaded dormant mode-only owner without cloning its mode into another window or task", async () => {
    const first = await renderer("primary-mode");
    await save(first, state({ appMode: "code", conversationId: "same-owner" }));
    await first.resetComposerDraftStorageForTests(true);
    const cold = await renderer("primary-mode");
    await cold.loadComposerDrafts();
    await save(cold, state({ appMode: "cowork", conversationId: "another-owner", draft: "another body",
      conversationWorkbenchStates: { "same-owner": cold.emptyComposerDraft() as never } }));
    const primaryRecords = await cold.loadComposerDrafts();
    expect(primaryRecords.find(record => record.owner.id === "same-owner")!.appMode).toBe("code");
    expect(primaryRecords.find(record => record.owner.id === "another-owner")!.appMode).toBe("cowork");
    const secondary = await renderer("secondary-mode");
    await save(secondary, state({ appMode: "cowork", conversationId: "same-owner", draft: "secondary body" }));
    expect((await secondary.loadComposerDrafts()).map(record => [record.owner.id, record.appMode])).toEqual([["same-owner", "cowork"]]);
  });

  it("observes a mode-only selection without marking a queued backup as mode metadata", async () => {
    const storage = await renderer("mode-inputs-window");
    const cowork = state({ appMode: "cowork", composerDraftsReady: true });
    const code = { ...cowork, appMode: "code" as const };
    expect(storage.composerDraftInputsEqual(storage.selectComposerDraftInputs(cowork), storage.selectComposerDraftInputs(code))).toBe(false);
    expect(storage.hasComposerDraft(code)).toBe(false);
    const queued = { ...storage.emptyComposerDraft(), queuedEdit: { ownerId: "owner", workspaceRoot: "", original: { id: "original", role: "user", content: "sent input" },
      backup: { ...storage.emptyComposerDraft(), draft: "original backup" }, backupDiffComments: [] } };
    const retained = storage.composerDraftOf({ ...code, ...queued } as never);
    expect(retained).not.toHaveProperty("appMode");
    expect(retained.queuedEdit!.backup).not.toHaveProperty("appMode");
    expect(retained.queuedEdit!.backup.draft).toBe("original backup");
  });
});
