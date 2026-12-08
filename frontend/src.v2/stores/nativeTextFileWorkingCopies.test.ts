import { afterEach, describe, expect, it, vi } from "vitest";
import type { EditorTab } from "./types";
vi.mock("./shared-helpers", () => ({ editorWorkspaceKey: (workspace: string) => workspace.toLowerCase().replace(/\\/g, "/"), editorPathComparisonKey: (path: string, workspace: string) => /^[a-z]:/i.test(workspace) ? path.toLowerCase() : path }));
vi.mock("./draft-window-owner", () => ({ draftWindowOwnerId: () => "primary" }));
import { NativeTextFileWorkingCopyManager, hasNativeShortAutoSaveDelay, type NativeTextFileWorkingCopyHost } from "./nativeTextFileWorkingCopies";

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
});
