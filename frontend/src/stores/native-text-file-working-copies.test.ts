import { afterEach, describe, expect, it, vi } from "vitest";
import type { EditorTab } from "./types";
vi.mock("./shared-helpers", () => ({ editorWorkspaceKey: (workspace: string) => workspace.toLowerCase().replace(/\\/g, "/"), editorPathComparisonKey: (path: string, workspace: string) => /^[a-z]:/i.test(workspace) ? path.toLowerCase() : path }));
vi.mock("./draft-window-owner", () => ({ draftWindowOwnerId: () => "primary" }));
import { NativeTextFileWorkingCopyManager, hasNativeShortAutoSaveDelay, type NativeTextFileWorkingCopyHost } from "./native-text-file-working-copies";

const file = (patch: Partial<EditorTab> = {}): EditorTab => ({ id: "file-a", path: "a.ts", content: "edited", original: "disk", loading: false, recoveryPending: false, error: null, ...patch });
const managers: NativeTextFileWorkingCopyManager[] = [];
function setup(preferences = { autoSave: "off" as "off" | "afterDelay", autoSaveDelay: 1000 }) {
  vi.useFakeTimers();
  const manager = new NativeTextFileWorkingCopyManager(); managers.push(manager);
  const host: NativeTextFileWorkingCopyHost = { preferences: () => preferences, isOpened: () => false, reopen: vi.fn(), save: vi.fn(async copy => ({ status: "saved", path: copy.tab.path })), changed: vi.fn() };
  manager.bindHost(host); manager.observeOpenTabs("/workspace", [file()]);
  return { manager, host, copy: manager.get("/workspace", "a.ts")!, preferences };
}
afterEach(() => { managers.splice(0).forEach(manager => manager.dispose()); vi.useRealTimers(); });

describe("installed text working-copy ownership", () => {
  it("uses short autosave for EditorInput.isSaving and keeps pending manual save distinct", async () => {
    const { manager, copy, preferences } = setup();
    let release!: (value: { status: "saved"; path: string }) => void;
    const pending = new Promise<{ status: "saved"; path: string }>(resolve => { release = resolve; });
    manager.joinSave(copy, pending); expect(copy.hasState(2)).toBe(true); expect(copy.isSaving()).toBe(false);
    preferences.autoSave = "afterDelay"; expect(copy.isSaving()).toBe(true);
    copy.inOrphanMode = true; expect(copy.hasState(4)).toBe(true); expect(copy.isSaving()).toBe(true);
    copy.inConflictMode = true; expect(copy.isSaving()).toBe(false); copy.inConflictMode = false;
    copy.inErrorMode = true; expect(copy.isSaving()).toBe(false); copy.inErrorMode = false;
    copy.update({ ...copy.tab, original: copy.tab.content }); expect(copy.hasState(0)).toBe(true); expect(copy.isSaving()).toBe(false);
    release({ status: "saved", path: "a.ts" }); await pending;
  });
  it("uses the source1000ms short delay boundary", () => {
    expect(hasNativeShortAutoSaveDelay({ autoSave: "afterDelay", autoSaveDelay: 1000 })).toBe(true);
    expect(hasNativeShortAutoSaveDelay({ autoSave: "afterDelay", autoSaveDelay: 1001 })).toBe(false);
    expect(hasNativeShortAutoSaveDelay({ autoSave: "off", autoSaveDelay: 1 })).toBe(false);
  });
  it("uses a configured zero delay without imposing the former renderer200ms minimum", async () => {
    const { host } = setup({ autoSave: "afterDelay", autoSaveDelay: 0 });
    await vi.advanceTimersByTimeAsync(0); expect(host.save).toHaveBeenCalledOnce();
  });
  it("marks a conflict as both source conflict and save-error states and suppresses automatic retries", async () => {
    const { manager, copy, host } = setup({ autoSave: "afterDelay", autoSaveDelay: 1000 });
    await manager.joinSave(copy, Promise.resolve({ status: "conflict", path: copy.tab.path })); await Promise.resolve();
    expect(copy.hasState(3)).toBe(true); expect(copy.hasState(5)).toBe(true);
    await vi.advanceTimersByTimeAsync(1000); expect(host.save).not.toHaveBeenCalled();
  });
  it("owns dirty buffers and autosave scheduling after the input closes", async () => {
    const { manager, host, copy } = setup({ autoSave: "afterDelay", autoSaveDelay: 1000 });
    manager.observeOpenTabs("/workspace", []); expect(copy.isOpen).toBe(false); expect(manager.retainsModel("/workspace", "a.ts")).toBe(true);
    await vi.advanceTimersByTimeAsync(800); expect(host.reopen).not.toHaveBeenCalled(); expect(host.save).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(200); expect(host.save).toHaveBeenCalledWith(copy);
  });
  it("reopens a closed dirty copy at800ms and preserves the authored record", async () => {
    const { manager, host, copy } = setup(); manager.detach("/workspace", copy.tab);
    await vi.advanceTimersByTimeAsync(799); expect(host.reopen).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1); expect(host.reopen).toHaveBeenCalledWith(copy); expect(copy.tab.content).toBe("edited");
  });
  it("does not reopen a pending save, then reopens the same copy after save failure", async () => {
    const { manager, host, copy } = setup({ autoSave: "afterDelay", autoSaveDelay: 1000 });
    let release!: (value: { status: "failed"; path: string }) => void;
    const pending = new Promise<{ status: "failed"; path: string }>(resolve => { release = resolve; });
    manager.joinSave(copy, pending); manager.detach("/workspace", copy.tab); await vi.advanceTimersByTimeAsync(1000);
    expect(host.reopen).not.toHaveBeenCalled(); release({ status: "failed", path: "a.ts" }); await pending; await vi.advanceTimersByTimeAsync(799);
    expect(host.reopen).not.toHaveBeenCalled(); await vi.advanceTimersByTimeAsync(1); expect(host.reopen).toHaveBeenCalledWith(copy); expect(copy.hasState(5)).toBe(true);
  });
  it("keeps newer text dirty after an ACK for an earlier submitted snapshot", async () => {
    const { manager, copy } = setup(); let release!: (value: { status: "saved"; path: string }) => void;
    const pending = new Promise<{ status: "saved"; path: string }>(resolve => { release = resolve; }); manager.joinSave(copy, pending);
    manager.detach("/workspace", copy.tab); copy.update({ ...copy.tab, content: "newer edit" }); copy.update({ ...copy.tab, original: "edited" });
    release({ status: "saved", path: "a.ts" }); await pending; await Promise.resolve();
    expect(copy.isDirty()).toBe(true); expect(copy.tab.content).toBe("newer edit"); expect(manager.get("/workspace", "a.ts")).toBe(copy);
  });
  it("joins dirty disposal and disposes only after dirty becomes clean", async () => {
    const { manager, copy } = setup(); const disposable = manager.canDispose(copy); expect(disposable).toBeInstanceOf(Promise);
    let resolved = false; void Promise.resolve(disposable).then(() => { resolved = true; }); await Promise.resolve(); expect(resolved).toBe(false);
    copy.update({ ...copy.tab, original: copy.tab.content }); expect(await disposable).toBe(true);
    manager.observeOpenTabs("/workspace", []); expect(copy.isDisposed()).toBe(true); expect(manager.get("/workspace", "a.ts")).toBeUndefined();
  });
  it("joins pending resolve even while the current snapshot is clean", async () => {
    const { manager, copy } = setup(); copy.update({ ...copy.tab, original: copy.tab.content });
    let release!: () => void; const pending = manager.joinResolve(copy, new Promise<void>(resolve => { release = resolve; }));
    manager.observeOpenTabs("/workspace", []); expect(copy.isDisposed()).toBe(false); const disposable = manager.canDispose(copy); expect(disposable).toBeInstanceOf(Promise);
    release(); await pending; expect(await disposable).toBe(true); expect(copy.isDisposed()).toBe(true);
  });
  it("keeps window and workspace owners separate while reopening joins the same live copy", () => {
    const { manager, copy } = setup(); manager.detach("/workspace", copy.tab);
    manager.observeOpenTabs("/workspace", [copy.tab]); expect(manager.get("/workspace", "a.ts")).toBe(copy); expect(copy.isOpen).toBe(true);
    manager.observeOpenTabs("/workspace", [file({ content: "other window" })], "secondary");
    manager.observeOpenTabs("/other", [file({ content: "other workspace" })]);
    expect(manager.get("/workspace", "a.ts", "secondary")?.tab.content).toBe("other window"); expect(copy.tab.content).toBe("edited");
    expect(manager.get("/other", "a.ts")?.tab.content).toBe("other workspace");
  });
  it("moves the same live working-copy owner when its editor input resource is renamed", () => {
    const { manager, copy } = setup(); manager.observeOpenTabs("/workspace", [{ ...copy.tab, path: "renamed.ts" }]);
    expect(manager.get("/workspace", "a.ts")).toBeUndefined(); expect(manager.get("/workspace", "renamed.ts")).toBe(copy);
    expect(manager.workingCopies("/workspace")).toHaveLength(1); expect(copy.tab.content).toBe("edited");
  });
  it("clears the native saved version internally and publishes dirty only after hard resolve", async () => {
    const { copy } = setup(); copy.inConflictMode = true; copy.inErrorMode = true;
    let finish!: (result: { status: "resolved"; tab: EditorTab }) => void;
    const changed = vi.fn(), dirty = vi.fn(); copy.onDidChange(changed); copy.onDidChangeDirty(dirty);
    const adopt = vi.fn(() => true);
    const pending = copy.revert(() => new Promise(resolve => { finish = resolve; }), adopt);
    expect(copy.isDirty()).toBe(false); expect(copy.hasState(3)).toBe(false); expect(copy.hasState(5)).toBe(false);
    expect(copy.tab).toMatchObject({ content: "edited", original: "disk" }); expect(changed).not.toHaveBeenCalled(); expect(dirty).not.toHaveBeenCalled();
    finish({ status: "resolved", tab: file({ content: "actual disk", original: "actual disk", contentHash: "actual" }) });
    expect(await pending).toBe(true); expect(adopt).toHaveBeenCalledOnce(); expect(copy.isDirty()).toBe(false);
    expect(copy.tab).toMatchObject({ content: "actual disk", original: "actual disk", contentHash: "actual" }); expect(dirty).toHaveBeenCalledOnce();
  });
  it("rolls back native dirty/error/conflict and preserves new text when forced read fails", async () => {
    const { copy } = setup(); copy.inConflictMode = true; copy.inErrorMode = true;
    let fail!: (reason: Error) => void;
    const adopt = vi.fn(() => true), pending = copy.revert(() => new Promise((_resolve, reject) => { fail = reject; }), adopt);
    copy.update({ ...copy.tab, content: "new edit while reading" }); const version = copy.versionId;
    fail(new Error("disk unavailable")); await expect(pending).rejects.toThrow("disk unavailable");
    expect(adopt).not.toHaveBeenCalled(); expect(copy.versionId).toBe(version);
    expect(copy.tab).toMatchObject({ content: "new edit while reading", original: "disk" }); expect(copy.isDirty()).toBe(true);
    expect(copy.hasState(3)).toBe(true); expect(copy.hasState(5)).toBe(true);
  });
  it("keeps the current saved buffer clean and orphaned when hard resolve reports not-found", async () => {
    const { copy } = setup(); const adopt = vi.fn(() => true);
    expect(await copy.revert(async () => ({ status: "missing" }), adopt)).toBe(true);
    expect(copy.tab).toMatchObject({ content: "edited", original: "edited" }); expect(copy.isDirty()).toBe(false); expect(copy.hasState(4)).toBe(true);
  });
  it("uses the revert saved version while newer model changes prevent disk adoption", async () => {
    const { copy } = setup(); let finish!: (result: { status: "unchanged" }) => void;
    const pending = copy.revert(() => new Promise(resolve => { finish = resolve; }), () => true);
    copy.update({ ...copy.tab, content: "disk" }); // Even returning to the old disk is newer than the revert saved version.
    expect(copy.isDirty()).toBe(true); finish({ status: "unchanged" }); expect(await pending).toBe(true);
    expect(copy.tab).toMatchObject({ content: "disk", original: "edited" }); expect(copy.isDirty()).toBe(true);
  });
  it("restores the original saved version when a renamed request loses ownership", async () => {
    const { manager, copy } = setup(); let finish!: (result: { status: "ignored" }) => void;
    const adopt = vi.fn(() => true), pending = copy.revert(() => new Promise(resolve => { finish = resolve; }), adopt);
    manager.moveResource(copy, { ...copy.tab, path: "renamed.ts" }); finish({ status: "ignored" }); expect(await pending).toBe(false);
    expect(adopt).not.toHaveBeenCalled(); expect(copy.tab).toMatchObject({ path: "renamed.ts", content: "edited", original: "disk" }); expect(copy.isDirty()).toBe(true);
  });
  it("owns readonly text models so native force-revert can reload their actual disk content", async () => {
    const { manager } = setup(); manager.observeOpenTabs("/workspace", [file({ readOnly: true })]);
    const copy = manager.get("/workspace", "a.ts")!;
    expect(copy.isOpen).toBe(true); expect(await copy.revert(async () => ({ status: "resolved", tab: file({ content: "readonly disk", original: "readonly disk", readOnly: true }) }), () => true)).toBe(true);
    expect(copy.tab).toMatchObject({ content: "readonly disk", original: "readonly disk", readOnly: true }); expect(copy.isDirty()).toBe(false);
  });
  it.each(["failed", "conflict"] as const)("marks a Revert-clean saved version dirty when the exact pending save %s", async status => {
    const { manager, copy } = setup();
    let finish!: (result: { status: typeof status; path: string }) => void;
    const pending = new Promise<{ status: typeof status; path: string }>(resolve => { finish = resolve; }); manager.joinSave(copy, pending);
    await copy.revert(async () => ({ status: "unchanged" }), () => true);
    const dirty = vi.fn(); copy.onDidChangeDirty(dirty); expect(copy.isDirty()).toBe(false);
    finish({ status, path: copy.tab.path }); await pending; await Promise.resolve();
    expect(copy.tab).toMatchObject({ content: "edited", original: "edited", nativeDirty: true });
    expect(copy.isDirty()).toBe(true); expect(copy.hasState(5)).toBe(true); expect(copy.hasState(3)).toBe(status === "conflict"); expect(dirty).toHaveBeenCalledOnce();
    copy.update({ ...copy.tab, preview: false }); expect(copy.isDirty()).toBe(true);
    copy.update({ ...copy.tab, content: "newer" }); expect(copy.isDirty()).toBe(true);
    copy.update({ ...copy.tab, content: "edited" }); expect(copy.isDirty()).toBe(false); expect(copy.hasState(5)).toBe(false);
  });
  it("retains a save error that arrives while hard revert is joining the pending write", async () => {
    const { manager, copy } = setup(); let finishSave!: (result: { status: "failed"; path: string }) => void;
    const save = new Promise<{ status: "failed"; path: string }>(resolve => { finishSave = resolve; }); manager.joinSave(copy, save);
    let finishRevert!: (result: { status: "unchanged" }) => void;
    const revert = copy.revert(() => new Promise(resolve => { finishRevert = resolve; }), () => true);
    finishSave({ status: "failed", path: copy.tab.path }); await save; expect(copy.isDirty()).toBe(true);
    finishRevert({ status: "unchanged" }); await revert; expect(copy.isDirty()).toBe(true); expect(copy.tab.nativeDirty).toBe(true);
  });
  it("does not adopt a retired save failure into the current working-copy save owner", async () => {
    const { manager, copy } = setup(); let finish!: (result: { status: "failed"; path: string }) => void;
    const old = new Promise<{ status: "failed"; path: string }>(resolve => { finish = resolve; }); manager.joinSave(copy, old);
    await copy.revert(async () => ({ status: "unchanged" }), () => true);
    const current = new Promise<{ status: "saved"; path: string }>(() => {}); manager.joinSave(copy, current);
    finish({ status: "failed", path: copy.tab.path }); await old; expect(copy.isDirty()).toBe(false); expect(copy.hasState(5)).toBe(false); expect(copy.pendingSave).toBe(current);
  });
  it("does not restore old dirty state after a newer write is accepted before the retired Revert read", async () => {
    const { copy } = setup(); let finish!: (result: { status: "ignored" }) => void;
    const revert = copy.revert(() => new Promise(resolve => { finish = resolve; }), () => true);
    copy.update({ ...copy.tab, content: "new accepted buffer", original: "new accepted buffer", contentHash: "accepted" }); copy.setNativeDirty(false);
    finish({ status: "ignored" }); expect(await revert).toBe(false);
    expect(copy.tab).toMatchObject({ content: "new accepted buffer", original: "new accepted buffer", contentHash: "accepted" }); expect(copy.isDirty()).toBe(false);
  });
  it("restores the exact native dirty value on read failure even after a clean buffer is edited", async () => {
    const { copy } = setup(); copy.update({ ...copy.tab, content: "disk" }); expect(copy.isDirty()).toBe(false);
    let fail!: (error: Error) => void; const revert = copy.revert(() => new Promise((_resolve, reject) => { fail = reject; }), () => true);
    copy.update({ ...copy.tab, content: "new text during clean revert" }); expect(copy.isDirty()).toBe(true);
    fail(new Error("read failed")); await expect(revert).rejects.toThrow("read failed");
    expect(copy.tab).toMatchObject({ content: "new text during clean revert", original: "disk", nativeDirty: false }); expect(copy.isDirty()).toBe(false);
    copy.update({ ...copy.tab, content: "subsequent input" }); expect(copy.isDirty()).toBe(true);
  });
});
