import type * as Monaco from "monaco-editor/editor/editor.api.js";
import type { EditorTab } from "../stores/types";
import type { WorkspaceProjectIndex, WorkspaceProjectIndexFile } from "../protocol/workspace";
import { useAppStore } from "../stores";
import { editorPathsEqual, normalizeEditorPath } from "../stores/shared-helpers";
import { isWindowsLikeWorkspacePath, workspacePathWithin, workspaceRootsEqual } from "../lib/workspace-path";
import { editorModelUri, setWorkspaceTypeScriptFiles } from "./monaco-language-services";
import { retainsWorkspaceBufferEditModel } from "./apply-workspace-buffer-edits";
import { installWorkspaceBulkEditUndo } from "./workspace-bulk-edit-undo";
import { editorFileLimitReason } from "../lib/editor-file-policy";
import { editorTabHasChanges } from "../lib/editor-encoding";
import { nativeTextFileWorkingCopies } from "../stores/native-text-file-working-copies";

export const isDependencyIndexPath = (path: string) => /(?:^|[/\\])node_modules(?:[/\\]|$)/i.test(path);
export const isIndexedSource = (file: WorkspaceProjectIndexFile) => (file.kind === "source" || file.kind === "declaration") && !isDependencyIndexPath(file.path);
export const isTypeScriptSourcePath = (path: string) => /\.[cm]?[jt]sx?$/i.test(path);
const modelLanguage = (path: string) => /\.[cm]?tsx?$/i.test(path) ? "typescript" : "javascript";

type OwnedModel = { model: Monaco.editor.ITextModel; listener: Monaco.IDisposable; disposal: Monaco.IDisposable };

/** Publishes project sources to the worker and owns models that are actually
 * opened or touched by a native edit. Disk snapshots never replace drafts. */
export class WorkspaceModelIndex {
  private files = new Map<string, WorkspaceProjectIndexFile>();
  private diskKeys = new Set<string>();
  private dependencyFileNames: string[] = [];
  private models = new Map<string, OwnedModel>();
  private pending = new Set<string>();
  private deletedOpenBuffers = new Set<string>();
  private suppressChanges = false;
  private disposed = false;
  private lastTabs: EditorTab[];
  private subscription: () => void;
  private modelCreation: Monaco.IDisposable;
  private bulkUndo: Monaco.IDisposable;
  private workingCopyChanges: Monaco.IDisposable;

  constructor(readonly monaco: typeof Monaco, readonly workspaceRoot: string, private readonly store = useAppStore) {
    this.lastTabs = store.getState().editorTabs;
    this.addOpenBuffers(this.lastTabs);
    this.publish();
    this.modelCreation = monaco.editor.onDidCreateModel((model) => this.attachModel(model));
    for (const model of monaco.editor.getModels()) this.attachModel(model);
    this.subscription = store.subscribe((state) => {
      if (workspaceRootsEqual(state.workingDirectory, workspaceRoot) && state.editorTabs !== this.lastTabs) this.syncTabs(state.editorTabs);
    });
    this.workingCopyChanges = nativeTextFileWorkingCopies.onDidChange(copy => {
      if (this.disposed || !workspaceRootsEqual(copy.workspace, workspaceRoot) || !this.eligibleTab(copy.tab)) return;
      const key = this.key(this.uri(copy.tab.path)), previous = this.files.get(key);
      if (previous && (previous.content !== this.diskContent(copy.tab) || previous.content_hash !== copy.tab.contentHash)) {
        this.files.set(key, this.tabSnapshot(copy.tab)); this.publish();
      }
    });
    this.bulkUndo = installWorkspaceBulkEditUndo(monaco, (uri) => {
      const file = this.files.get(this.key(uri));
      if (file && isIndexedSource(file)) return true;
      if (uri.scheme !== "file" || !workspacePathWithin(uri.fsPath, this.workspaceRoot)) return false;
      const path = normalizeEditorPath(uri.fsPath, this.workspaceRoot);
      if (isDependencyIndexPath(path)) return false;
      const tab = this.tabFor(path);
      if (tab?.readOnly) return false;
      return Boolean(tab || retainsWorkspaceBufferEditModel(this.workspaceRoot, path));
    });
  }

  private uri(path: string): Monaco.Uri { return this.monaco.Uri.parse(editorModelUri(path, this.workspaceRoot)); }
  private key(uri: Monaco.Uri): string { const name = uri.toString(); return isWindowsLikeWorkspacePath(this.workspaceRoot) ? name.toLowerCase() : name; }
  private tabFor(path: string): EditorTab | undefined { return this.store.getState().editorTabs.find((tab) => editorPathsEqual(tab.path, path, this.workspaceRoot)); }
  private eligibleTab(tab: EditorTab): boolean {
    return !tab.loading && !tab.error && !tab.largeFile && !tab.readOnly && isTypeScriptSourcePath(tab.path)
      && workspacePathWithin(this.uri(tab.path).fsPath, this.workspaceRoot) && !isDependencyIndexPath(tab.path);
  }
  private diskContent(tab: EditorTab): string { return tab.diskContent ?? tab.original; }
  private hasPendingOperation(tab: EditorTab): boolean {
    const copy = nativeTextFileWorkingCopies.get(this.workspaceRoot, tab.path);
    return Boolean(copy && copy.tab.id === tab.id && !copy.isDisposed() && (copy.pendingSave || copy.pendingResolve));
  }
  private tabSnapshot(tab: EditorTab): WorkspaceProjectIndexFile {
    return { path: tab.path, content: this.diskContent(tab), content_hash: tab.contentHash ?? "", size_bytes: tab.sizeBytes,
      kind: /\.d\.[cm]?ts$/i.test(tab.path) ? "declaration" : "source" };
  }
  private addOpenBuffers(tabs: EditorTab[]): boolean {
    let added = false;
    for (const tab of tabs) {
      if (!this.eligibleTab(tab)) continue;
      const key = this.key(this.uri(tab.path));
      if (!this.files.has(key)) { this.files.set(key, this.tabSnapshot(tab)); added = true; }
    }
    return added;
  }

  private attachModel(model: Monaco.editor.ITextModel): void {
    const key = this.key(model.uri);
    const file = this.files.get(key);
    if (!file || !isIndexedSource(file) || this.models.get(key)?.model === model) return;
    const listener = model.onDidChangeContent(() => {
      if (this.suppressChanges || this.disposed) return;
      this.pending.add(key);
      if (this.pending.size === 1) queueMicrotask(() => this.flushChanges());
    });
    const disposal = model.onWillDispose(() => {
      this.flushChanges();
      listener.dispose();
      disposal.dispose();
      this.models.delete(key);
    });
    this.models.set(key, { model, listener, disposal });
    nativeTextFileWorkingCopies.get(this.workspaceRoot, file.path)?.attachModel(model);
  }

  private flushChanges(): void {
    const changes = [];
    for (const key of this.pending) {
      const file = this.files.get(key);
      const owned = this.models.get(key);
      if (file && owned) changes.push({ path: file.path, content: owned.model.getValue(undefined, true), original: file.content,
        contentHash: file.content_hash, sizeBytes: file.size_bytes ?? file.size });
    }
    this.pending.clear();
    if (changes.length) this.store.getState().adoptEditorModelChanges(changes, this.workspaceRoot);
  }

  private setModelValue(model: Monaco.editor.ITextModel, content: string): void {
    if (model.getValue(undefined, true) === content) return;
    this.suppressChanges = true;
    model.setValue(content);
    this.suppressChanges = false;
  }

  private syncTabs(tabs: EditorTab[]): void {
    const previous = this.lastTabs;
    this.lastTabs = tabs;
    let changedNames = tabs.some((tab) => tab.readOnly !== previous.find((entry) => entry.id === tab.id)?.readOnly)
      || previous.some((tab) => tab.readOnly && !tabs.some((entry) => entry.id === tab.id));
    for (const tab of tabs) {
      if (!this.eligibleTab(tab)) continue;
      const old = previous.find((entry) => entry.id === tab.id);
      if (old && !editorPathsEqual(old.path, tab.path, this.workspaceRoot)) {
        this.files.delete(this.key(this.uri(old.path)));
        changedNames = true;
      }
      const key = this.key(this.uri(tab.path));
      if (old?.externalChanged && !tab.externalChanged) this.deletedOpenBuffers.delete(tab.id);
      const record = this.files.get(key);
      if (!record) { this.files.set(key, this.tabSnapshot(tab)); changedNames = true; }
      else if (old && (this.diskContent(old) !== this.diskContent(tab) || old.contentHash !== tab.contentHash)) this.files.set(key, this.tabSnapshot(tab));
      const model = this.monaco.editor.getModel(this.uri(tab.path));
      if (model) {
        this.attachModel(model);
        if (!old || old.content !== tab.content) this.setModelValue(model, tab.content);
      }
    }
    for (const tab of previous) {
      if (tabs.some((entry) => entry.id === tab.id)) continue;
      const key = this.key(this.uri(tab.path));
      this.deletedOpenBuffers.delete(tab.id);
      if (!this.eligibleTab(tab)) continue;
      const file = this.files.get(key);
      const owned = this.models.get(key);
      if (nativeTextFileWorkingCopies.retainsModel(this.workspaceRoot, tab.path)) continue;
      if (!this.diskKeys.has(key)) {
        this.files.delete(key);
        owned?.model.dispose();
        changedNames = true;
      } else if (file && owned) this.setModelValue(owned.model, tab.externalChanged ? file.content : tab.original);
      else if (owned) owned.model.dispose();
    }
    if (changedNames) this.publish();
  }

  async applySnapshot(snapshot: WorkspaceProjectIndex, includeDependencies: boolean, signal: AbortSignal): Promise<Array<{ path: string; message: string }>> {
    if (signal.aborted || this.disposed) return [];
    this.flushChanges();
    const issues: Array<{ path: string; message: string }> = [];
    const sources: WorkspaceProjectIndexFile[] = [];
    const next = snapshot.base_revision != null ? new Map(this.files) : new Map<string, WorkspaceProjectIndexFile>();
    const nextDiskKeys = snapshot.base_revision != null ? new Set(this.diskKeys) : new Set<string>();
    for (const path of snapshot.removed_paths ?? []) {
      const key = this.key(this.uri(path));
      next.delete(key);
      nextDiskKeys.delete(key);
    }
    if (snapshot.dependency_paths != null) this.dependencyFileNames = snapshot.dependency_paths.map((path) => this.uri(path).toString());
    if (!includeDependencies) for (const [key, file] of this.files) if (isDependencyIndexPath(file.path)) {
      next.set(key, file); nextDiskKeys.add(key);
    }
    for (const file of snapshot.files) {
      if (isIndexedSource(file)) {
        const warning = editorFileLimitReason(file.content, file.size_bytes ?? file.size);
        if (warning) {
          const key = this.key(this.uri(file.path));
          next.delete(key); nextDiskKeys.delete(key);
          issues.push({ path: file.path, message: warning });
          const tab = this.tabFor(file.path);
          if (tab && (editorTabHasChanges(tab) || this.hasPendingOperation(tab))) {
            this.store.getState().markTabExternalChanged(tab.path, { workspaceRoot: this.workspaceRoot });
          } else {
            if (tab) this.store.getState().markTabLoaded(tab.path, "", undefined, file.content_hash,
              { sizeBytes: file.size_bytes ?? file.size, largeFile: true, loadWarning: warning, readOnly: tab.readOnly });
            this.monaco.editor.getModel(this.uri(file.path))?.dispose();
          }
          continue;
        }
        sources.push(file);
      }
      const key = this.key(this.uri(file.path));
      next.set(key, file); nextDiskKeys.add(key);
    }
    this.files = next;
    this.diskKeys = nextDiskKeys;
    for (const tab of this.store.getState().editorTabs) {
      if (this.eligibleTab(tab) && !this.diskKeys.has(this.key(this.uri(tab.path)))) {
        this.deletedOpenBuffers.add(tab.id);
        this.store.getState().markTabExternalChanged(tab.path, { workspaceRoot: this.workspaceRoot });
      }
    }
    this.addOpenBuffers(this.store.getState().editorTabs);
    for (const file of sources) {
      if (signal.aborted || this.disposed) return issues;
      const tab = this.tabFor(file.path);
      const dirty = tab && editorTabHasChanges(tab);
      const pending = tab && this.hasPendingOperation(tab);
      const diskChanged = tab && (this.diskContent(tab) !== file.content || tab.contentHash !== file.content_hash);
      // TextFileEditorModel resolves never adopt disk snapshots while saving
      // or joining another resolve. Revert's saved version can also differ
      // from the acknowledged physical disk without making the model dirty.
      const retainBuffer = tab && (dirty || pending || !diskChanged);
      const deletedOpenBuffer = Boolean(tab && this.deletedOpenBuffers.has(tab.id));
      // Native TS providers already create target models from extraLibs when
      // navigation or a rename touches them. Indexing needs no TextModels.
      const model = this.monaco.editor.getModel(this.uri(file.path))
        ?? (tab ? this.monaco.editor.createModel(retainBuffer ? tab.content : file.content, modelLanguage(file.path), this.uri(file.path)) : null);
      if (model) this.attachModel(model);
      if (retainBuffer) {
        this.setModelValue(model!, tab.content);
        if (dirty || pending || deletedOpenBuffer) this.store.getState().markTabExternalChanged(tab.path, { workspaceRoot: this.workspaceRoot,
          changed: Boolean(diskChanged || deletedOpenBuffer) });
      } else if (tab) {
        if (diskChanged) this.store.getState().markTabLoaded(tab.path, file.content, undefined, file.content_hash, { sizeBytes: file.size_bytes ?? file.size, readOnly: tab.readOnly });
        this.setModelValue(model!, file.content);
        if (deletedOpenBuffer) {
          this.deletedOpenBuffers.add(tab.id);
          this.store.getState().markTabExternalChanged(tab.path, { workspaceRoot: this.workspaceRoot });
        }
      } else if (model) this.setModelValue(model, file.content);
    }
    for (const [key, owned] of [...this.models]) {
      if (this.files.has(key)) continue;
      const tab = this.store.getState().editorTabs.find((entry) => this.key(this.uri(entry.path)) === key);
      if (tab) this.store.getState().markTabExternalChanged(tab.path, { workspaceRoot: this.workspaceRoot });
      else owned.model.dispose();
    }
    if (!signal.aborted && !this.disposed) this.publish();
    return issues;
  }

  addConfigurations(files: WorkspaceProjectIndexFile[]): void {
    for (const file of files) {
      const key = this.key(this.uri(file.path));
      this.files.set(key, file); this.diskKeys.add(key);
    }
  }

  noteFileChanges(changes: Array<{ path: string; event: string }>): void {
    this.flushChanges();
    let changed = false;
    for (const change of changes) {
      if (isDependencyIndexPath(change.path)) this.files.delete(this.key(this.uri(change.path)));
      if (!/^(deleted|delete|removed|remove)$/i.test(change.event)) continue;
      const key = this.key(this.uri(change.path));
      this.diskKeys.delete(key);
      const tab = this.tabFor(change.path);
      if (tab) {
        this.deletedOpenBuffers.add(tab.id);
        this.store.getState().markTabExternalChanged(tab.path, { workspaceRoot: this.workspaceRoot });
      }
      else {
        this.files.delete(key);
        this.models.get(key)?.model.dispose();
        changed = true;
      }
    }
    if (changed) this.publish();
  }

  publish(): void {
    const sourceFileNames = [...this.files.values()].filter(isIndexedSource).map((file) => this.uri(file.path).toString());
    const readOnlyFileNames = this.store.getState().editorTabs.filter((tab) => tab.readOnly).map((tab) => this.uri(tab.path).toString());
    setWorkspaceTypeScriptFiles({ workspaceRoot: this.uri(".").toString(), sourceFileNames, dependencyFileNames: this.dependencyFileNames, readOnlyFileNames, caseSensitive: !isWindowsLikeWorkspacePath(this.workspaceRoot) },
      [...this.files.values()].map((file) => ({ filePath: this.uri(file.path).toString(), content: file.content })));
  }
  resources(): Monaco.Uri[] { return [...this.models.values()].map(({ model }) => model.uri); }
  sourceFiles(): Array<{ uri: Monaco.Uri; content: string }> {
    return [...this.files.values()].filter(isIndexedSource).map((file) => ({ uri: this.uri(file.path), content: file.content }));
  }
  ownsModel(path: string): boolean { return this.models.has(this.key(this.uri(path))); }
  sourceCount(): number { return [...this.files.entries()].filter(([key, file]) => this.diskKeys.has(key) && isIndexedSource(file)).length; }
  configurationPath(uri: string): string { return this.monaco.Uri.parse(uri).fsPath; }

  dispose(): void {
    this.flushChanges();
    this.disposed = true;
    this.subscription();
    this.workingCopyChanges.dispose();
    this.modelCreation.dispose();
    this.bulkUndo.dispose();
    for (const owned of this.models.values()) {
      owned.listener.dispose(); owned.disposal.dispose();
      const path = normalizeEditorPath(owned.model.uri.fsPath, this.workspaceRoot);
      const copy = nativeTextFileWorkingCopies.get(this.workspaceRoot, path);
      if (copy && nativeTextFileWorkingCopies.retainsModel(this.workspaceRoot, path)) copy.attachModel(owned.model);
      else owned.model.dispose();
    }
    this.models.clear();
    setWorkspaceTypeScriptFiles({ workspaceRoot: this.uri(".").toString(), sourceFileNames: [], readOnlyFileNames: [], caseSensitive: !isWindowsLikeWorkspacePath(this.workspaceRoot) }, []);
  }
}
