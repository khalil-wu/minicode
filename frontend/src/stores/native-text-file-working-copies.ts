/* Copyright (c) Microsoft Corporation. Licensed under the MIT License.
 * Installed TextFileEditorModel.hasState (8042486), file working-copy manager
 * canDispose (10065007) and TextFileEditorTracker (21469865..21470990).
 * EditorTab is the existing text/baseline record; input membership is separate.
 */
import { Emitter } from "monaco-editor/base/common/event.js";
import { RunOnceScheduler } from "monaco-editor/base/common/async.js";
import type * as Monaco from "monaco-editor/editor/editor.api.js";
import type { EditorTab } from "./types";
import type { WorkbenchPreferences } from "../lib/workbench-preferences";
import { editorTabHasChanges } from "../lib/editor-encoding";
import { editorPathComparisonKey, editorWorkspaceKey } from "./shared-helpers";
import { draftWindowOwnerId } from "./draft-window-owner";

// RunOnceWorker is omitted from shipped Monaco; its scheduler is shipped.
class RunOnceWorker<T> extends RunOnceScheduler {
  private units: T[] = [];
  constructor(private readonly worker: (units: T[]) => void, delay: number) { super(() => {}, delay); }
  work(unit: T) { this.units.push(unit); if (!this.isScheduled()) this.schedule(); }
  clear() { this.units = []; this.cancel(); }
  protected override doRun() { const units = this.units; this.units = []; this.worker(units); }
  override dispose() { this.units = []; super.dispose(); }
}

type SaveResult = { status: "saved" | "failed" | "conflict" | "ignored"; path: string };
export type NativeTextFileRevertResult = { status: "resolved"; tab: EditorTab } | { status: "unchanged" | "missing" | "ignored" };
type PreferenceSnapshot = Pick<WorkbenchPreferences, "autoSave" | "autoSaveDelay">;
export interface NativeTextFileWorkingCopyHost {
  preferences(): PreferenceSnapshot;
  isOpened(copy: NativeTextFileWorkingCopy): boolean;
  reopen(copy: NativeTextFileWorkingCopy): void;
  save(copy: NativeTextFileWorkingCopy): Promise<SaveResult>;
  changed(copy: NativeTextFileWorkingCopy): void;
}
const resourceKey = (workspace: string, path: string, owner: string) => JSON.stringify([owner, editorWorkspaceKey(workspace), editorPathComparisonKey(path, workspace)]);
const nativeAutoSaveDelay = (preferences: PreferenceSnapshot) => typeof preferences.autoSaveDelay === "number" && preferences.autoSaveDelay >= 0 ? preferences.autoSaveDelay : 1000;
export const hasNativeShortAutoSaveDelay = (preferences: PreferenceSnapshot) => preferences.autoSave === "afterDelay" && nativeAutoSaveDelay(preferences) <= 1000;

export class NativeTextFileWorkingCopy {
  readonly dirtyChanged = new Emitter<void>();
  readonly onDidChangeDirty = this.dirtyChanged.event;
  readonly changed = new Emitter<void>();
  readonly onDidChange = this.changed.event;
  isOpen = true;
  inConflictMode = false;
  inErrorMode = false;
  inOrphanMode = false;
  pendingResolve: Promise<unknown> | undefined;
  pendingSave: Promise<SaveResult> | undefined;
  private disposed = false;
  private contentVersion = 0;
  private revertSavedVersion: { content: string; encodingVersion: number; dirty?: boolean } | undefined;
  private revertGeneration = 0;
  private revertedSave: { pending: Promise<SaveResult>; tab: EditorTab } | undefined;
  private model: Monaco.editor.ITextModel | undefined;
  private modelChanges: Monaco.IDisposable | undefined;
  private modelDisposal: Monaco.IDisposable | undefined;
  private readonly autoSave: RunOnceScheduler;
  constructor(readonly workspace: string, public tab: EditorTab, readonly ownerId: string, readonly manager: NativeTextFileWorkingCopyManager) {
    this.autoSave = new RunOnceScheduler(() => { void this.manager.save(this); }, 1000);
  }
  isDisposed() { return this.disposed; }
  get versionId() { return this.contentVersion; }
  savedVersionAfterRevert(pending: Promise<SaveResult>, original: string, contentHash?: string, byteHash?: string) {
    const saved = this.revertedSave;
    return saved?.pending === pending && saved.tab.path === this.tab.path && saved.tab.original === original
      && saved.tab.contentHash === contentHash && saved.tab.byteHash === byteHash ? saved.tab.content : undefined;
  }
  isDirty() {
    const saved = this.revertSavedVersion;
    return (saved ? saved.dirty ?? (this.tab.content !== saved.content || Boolean(this.tab.encodingDirty && (this.tab.encodingVersion ?? 0) !== saved.encodingVersion))
      : editorTabHasChanges(this.tab)) || Boolean(this.tab.recoveryPending);
  }
  hasState(state: number) {
    switch (state) {
      case 3: return this.inConflictMode;
      case 1: return this.isDirty();
      case 5: return this.inErrorMode;
      case 4: return this.inOrphanMode;
      case 2: return Boolean(this.pendingSave);
      case 0: return !this.isDirty();
      default: return false;
    }
  }
  isSaving() {
    if (this.hasState(0) || this.hasState(3) || this.hasState(5)) return false;
    return hasNativeShortAutoSaveDelay(this.manager.preferences());
  }
  update(tab: EditorTab) {
    const dirty = this.isDirty(), previous = this.tab;
    if (tab.content !== previous.content) this.contentVersion++;
    // Native content changes compare the model's saved version again. The
    // explicit save-error dirty state survives unrelated metadata updates.
    const contentChanged = tab.content !== previous.content || tab.encodingVersion !== previous.encodingVersion;
    this.tab = contentChanged ? { ...tab, nativeDirty: undefined } : tab;
    if (contentChanged && this.revertSavedVersion) this.revertSavedVersion.dirty = undefined;
    if (!this.isDirty()) { this.inConflictMode = false; this.inErrorMode = false; }
    this.changed.fire();
    if (dirty !== this.isDirty()) this.dirtyChanged.fire();
    if (!this.disposed && (tab.content !== previous.content || tab.encodingVersion !== previous.encodingVersion || dirty !== this.isDirty())) this.scheduleAutoSave();
  }
  setNativeDirty(dirty: boolean) {
    const override = dirty ? true : undefined;
    if (this.disposed || this.tab.nativeDirty === override && (!this.revertSavedVersion || this.revertSavedVersion.dirty === dirty)) return;
    const previous = this.isDirty();
    this.tab = { ...this.tab, nativeDirty: override };
    if (this.revertSavedVersion) this.revertSavedVersion.dirty = dirty;
    this.changed.fire();
    if (previous !== this.isDirty()) this.dirtyChanged.fire();
  }
  /** TextFileEditorModel.revert: clear dirty and saved version internally,
   * force-resolve, and roll back those fields on every error except not-found.
   * The dirty event follows resolve; a pending read never deletes the backup. */
  async revert(resolve: () => Promise<NativeTextFileRevertResult>, adopt: (tab: EditorTab) => boolean): Promise<boolean> {
    if (this.disposed || this.tab.loading || this.tab.recoveryPending) return false;
    const dirty = this.isDirty(), before = this.tab, pendingSave = this.pendingSave;
    const conflict = this.inConflictMode, error = this.inErrorMode;
    const saved = this.revertSavedVersion, generation = ++this.revertGeneration;
    this.revertSavedVersion = { content: before.content, encodingVersion: before.encodingVersion ?? 0, dirty: false };
    this.inConflictMode = false; this.inErrorMode = false; this.autoSave.cancel();
    const rollback = (restoreDirty = true) => {
      if (this.disposed || this.revertGeneration !== generation) return;
      this.revertSavedVersion = saved;
      if (restoreDirty) { this.inConflictMode = conflict; this.inErrorMode = error; this.tab = { ...this.tab, nativeDirty: dirty }; }
      this.changed.fire();
    };
    try {
      const result = await resolve();
      if (this.disposed || this.revertGeneration !== generation) return false;
      // Retired requests no longer own the current save/resource state. Keep
      // its latest dirty flag, including a newer acknowledged clean buffer.
      if (result.status === "ignored") { rollback(false); return false; }
      const next = result.status === "resolved" ? { ...result.tab, nativeDirty: undefined } : {
        ...this.tab, original: before.content, nativeDirty: this.revertSavedVersion?.dirty ? true : undefined,
        encodingDirty: (this.tab.encodingVersion ?? 0) === (before.encodingVersion ?? 0) ? false : this.tab.encodingDirty,
        draftRestored: false,
      };
      if (!adopt(next)) { rollback(false); return false; }
      if (next.content !== this.tab.content) this.contentVersion++;
      this.tab = next; this.revertSavedVersion = undefined;
      this.revertedSave = result.status === "unchanged" && pendingSave ? { pending: pendingSave, tab: before } : undefined;
      if (result.status === "resolved") this.inOrphanMode = false;
      else if (result.status === "missing") this.inOrphanMode = true;
      if (!this.isDirty()) this.autoSave.cancel();
      this.changed.fire();
      if (dirty) this.dirtyChanged.fire();
      return true;
    } catch (failure) { rollback(); throw failure; }
  }
  attachModel(model: Monaco.editor.ITextModel) {
    if (this.model === model || this.disposed) return;
    this.modelChanges?.dispose(); this.modelDisposal?.dispose(); this.model = model;
    this.modelChanges = model.onDidChangeContent(() => {
      const content = model.getValue(undefined, true);
      if (content !== this.tab.content) this.update({ ...this.tab, content });
    });
    this.modelDisposal = model.onWillDispose(() => { this.modelChanges?.dispose(); this.modelDisposal?.dispose(); this.model = undefined; });
  }
  scheduleAutoSave() {
    const preferences = this.manager.preferences();
    if (preferences.autoSave !== "afterDelay" || !this.isDirty() || this.tab.readOnly || this.tab.loading || this.tab.error || this.tab.largeFile
      || this.tab.externalChanged || this.inConflictMode || this.inErrorMode || this.tab.recoveryPending) { this.autoSave.cancel(); return; }
    this.autoSave.schedule(nativeAutoSaveDelay(preferences));
  }
  dispose() {
    if (this.disposed) return;
    this.disposed = true; this.autoSave.dispose(); this.modelChanges?.dispose(); this.modelDisposal?.dispose();
    if (this.model && !this.model.isDisposed()) this.model.dispose();
    this.model = undefined; this.dirtyChanged.dispose(); this.changed.dispose();
  }
}

export class NativeTextFileWorkingCopyManager {
  private readonly mapResourceToWorkingCopy = new Map<string, NativeTextFileWorkingCopy>();
  private readonly mapResourceToListeners = new Map<NativeTextFileWorkingCopy, Monaco.IDisposable[]>();
  private readonly modelReferences = new Map<NativeTextFileWorkingCopy, number>();
  private readonly changed = new Emitter<NativeTextFileWorkingCopy>();
  readonly onDidChange = this.changed.event;
  private host: NativeTextFileWorkingCopyHost | undefined;
  private readonly ensureDirtyFilesAreOpenedWorker = new RunOnceWorker<NativeTextFileWorkingCopy>(copies => this.ensureDirtyTextFilesAreOpened(copies), 800);
  preferences(): PreferenceSnapshot { return this.host?.preferences() ?? { autoSave: "off", autoSaveDelay: 1000 }; }
  bindHost(host: NativeTextFileWorkingCopyHost) {
    this.host = host;
    for (const copy of this.workingCopies()) { copy.scheduleAutoSave(); if (copy.isDirty()) this.ensureDirtyFilesAreOpenedWorker.work(copy); }
  }
  workingCopies(workspace?: string, ownerId = draftWindowOwnerId()) {
    return [...this.mapResourceToWorkingCopy.values()].filter(copy => copy.ownerId === ownerId && (workspace === undefined || editorWorkspaceKey(copy.workspace) === editorWorkspaceKey(workspace)));
  }
  get(workspace: string, path: string, ownerId = draftWindowOwnerId()) { return this.mapResourceToWorkingCopy.get(resourceKey(workspace, path, ownerId)); }
  findById(workspace: string, id: string, ownerId = draftWindowOwnerId()) { return this.workingCopies(workspace, ownerId).find(copy => copy.tab.id === id); }
  /** TextModelResolverService references may hold a file model without opening
   * a file editor. All references resolve to the same TextFile working copy. */
  acquireModelReference(workspace: string, tab: EditorTab, model: Monaco.editor.ITextModel, ownerId = draftWindowOwnerId()) {
    let copy = this.get(workspace, tab.path, ownerId);
    if (!copy) {
      copy = new NativeTextFileWorkingCopy(workspace, tab, ownerId, this);
      copy.isOpen = false;
      this.add(copy);
    }
    copy.attachModel(model);
    this.modelReferences.set(copy, (this.modelReferences.get(copy) ?? 0) + 1);
    let disposed = false;
    return { object: copy, dispose: () => {
      if (disposed) return;
      disposed = true;
      const count = (this.modelReferences.get(copy!) ?? 0) - 1;
      if (count > 0) this.modelReferences.set(copy!, count);
      else { this.modelReferences.delete(copy!); this.maybeDispose(copy!); }
    } };
  }
  observeOpenTabs(workspace: string, tabs: readonly EditorTab[], ownerId = draftWindowOwnerId()) {
    const open = new Set(tabs.map(tab => tab.id));
    for (const tab of tabs) {
      if (tab.gitGraphComparison || tab.gitResourceInput || tab.scmMultiDiffInput || tab.largeFile) continue;
      let copy = this.get(workspace, tab.path, ownerId) ?? this.findById(workspace, tab.id, ownerId);
      if (!copy) { copy = new NativeTextFileWorkingCopy(workspace, tab, ownerId, this); this.add(copy); }
      else if (copy.tab !== tab) this.moveResource(copy, tab);
      copy.isOpen = true;
    }
    for (const copy of this.workingCopies(workspace, ownerId)) if (copy.isOpen && !open.has(copy.tab.id)) { copy.isOpen = false; this.maybeDispose(copy); if (!copy.isDisposed()) this.host?.changed(copy); }
  }
  private add(copy: NativeTextFileWorkingCopy) {
    this.mapResourceToWorkingCopy.set(resourceKey(copy.workspace, copy.tab.path, copy.ownerId), copy);
    this.mapResourceToListeners.set(copy, [copy.onDidChange(() => { this.changed.fire(copy); this.host?.changed(copy); }), copy.onDidChangeDirty(() => { this.ensureDirtyFilesAreOpenedWorker.work(copy); this.maybeDispose(copy); })]);
    copy.scheduleAutoSave();
    if (copy.isDirty()) this.ensureDirtyFilesAreOpenedWorker.work(copy);
  }
  moveResource(copy: NativeTextFileWorkingCopy, tab: EditorTab) {
    const previous = resourceKey(copy.workspace, copy.tab.path, copy.ownerId), next = resourceKey(copy.workspace, tab.path, copy.ownerId);
    if (previous !== next) { this.mapResourceToWorkingCopy.delete(previous); this.mapResourceToWorkingCopy.set(next, copy); }
    copy.update(tab);
  }
  detach(workspace: string, tab: EditorTab, ownerId = draftWindowOwnerId()) {
    let copy = this.get(workspace, tab.path, ownerId);
    if (!copy) { copy = new NativeTextFileWorkingCopy(workspace, tab, ownerId, this); this.add(copy); }
    if (copy.tab !== tab) copy.update(tab);
    copy.isOpen = false; this.maybeDispose(copy); return copy;
  }
  retainsModel(workspace: string, path: string) {
    const copy = this.get(workspace, path); return Boolean(copy && !copy.isDisposed() && (copy.isOpen || copy.isDirty() || copy.pendingResolve || copy.pendingSave || this.modelReferences.has(copy)));
  }
  private maybeDispose(copy: NativeTextFileWorkingCopy) {
    if (copy.isOpen || copy.isDirty() || copy.pendingResolve || this.modelReferences.has(copy)) return;
    this.mapResourceToWorkingCopy.delete(resourceKey(copy.workspace, copy.tab.path, copy.ownerId));
    this.mapResourceToListeners.get(copy)?.forEach(listener => listener.dispose()); this.mapResourceToListeners.delete(copy); copy.dispose();
  }
  canDispose(copy: NativeTextFileWorkingCopy): boolean | Promise<boolean> {
    if (copy.isDisposed() || !copy.pendingResolve && !copy.isDirty()) return true;
    return this.doCanDispose(copy);
  }
  private async doCanDispose(copy: NativeTextFileWorkingCopy): Promise<boolean> {
    if (copy.pendingResolve) { await copy.pendingResolve; return this.canDispose(copy); }
    if (copy.isDirty()) { await new Promise<void>(resolve => { const listener = copy.onDidChangeDirty(() => { listener.dispose(); resolve(); }); }); return this.canDispose(copy); }
    return true;
  }
  joinResolve(copy: NativeTextFileWorkingCopy, pending: Promise<unknown>) {
    copy.pendingResolve = pending;
    const settled = () => { if (copy.isDisposed()) return; if (copy.pendingResolve === pending) copy.pendingResolve = undefined; this.maybeDispose(copy); };
    void pending.then(settled, settled);
    return pending;
  }
  joinSave(copy: NativeTextFileWorkingCopy, pending: Promise<SaveResult>) {
    copy.inErrorMode = false;
    copy.pendingSave = pending;
    void pending.then(result => {
      if (copy.isDisposed() || copy.pendingSave !== pending) return;
      if (result.status === "failed" || result.status === "conflict") { copy.setNativeDirty(true); copy.inErrorMode = true; copy.inConflictMode = result.status === "conflict"; this.ensureDirtyFilesAreOpenedWorker.work(copy); }
      else if (result.status === "saved") {
        // Success clears dirty only when the submitted saved version is still
        // the current buffer. A newer buffer retains its native dirty state.
        if (copy.tab.content === copy.tab.original && !copy.tab.encodingDirty) copy.setNativeDirty(false);
        copy.inOrphanMode = false;
      }
    }).finally(() => { if (copy.isDisposed()) return; if (copy.pendingSave === pending) copy.pendingSave = undefined; this.changed.fire(copy); this.host?.changed(copy); this.maybeDispose(copy); });
    return pending;
  }
  async save(copy: NativeTextFileWorkingCopy) {
    if (!this.host || copy.isDisposed() || !copy.isDirty() || copy.hasState(3) || copy.hasState(5)) return;
    await this.host.save(copy);
  }
  private ensureDirtyTextFilesAreOpened(copies: NativeTextFileWorkingCopy[]) {
    const unique = [...new Set(copies)].filter(copy => !copy.isDisposed() && copy.isDirty() && !copy.hasState(2)
      && !(hasNativeShortAutoSaveDelay(this.preferences()) && !copy.hasState(5)) && !copy.isOpen && !this.host?.isOpened(copy));
    for (const copy of unique) this.host?.reopen(copy);
  }
  resetForTests() {
    this.ensureDirtyFilesAreOpenedWorker.clear();
    for (const listeners of this.mapResourceToListeners.values()) listeners.forEach(listener => listener.dispose());
    this.mapResourceToListeners.clear();
    for (const copy of this.mapResourceToWorkingCopy.values()) copy.dispose();
    this.mapResourceToWorkingCopy.clear(); this.modelReferences.clear(); this.host = undefined;
  }
  dispose() {
    this.ensureDirtyFilesAreOpenedWorker.dispose();
    for (const listeners of this.mapResourceToListeners.values()) listeners.forEach(listener => listener.dispose());
    this.mapResourceToListeners.clear();
    for (const copy of this.mapResourceToWorkingCopy.values()) copy.dispose();
    this.mapResourceToWorkingCopy.clear(); this.modelReferences.clear(); this.changed.dispose(); this.host = undefined;
  }
}
export const nativeTextFileWorkingCopies = new NativeTextFileWorkingCopyManager();
