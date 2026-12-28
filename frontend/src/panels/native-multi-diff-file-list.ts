/* Copyright (c) Microsoft Corporation. Licensed under the MIT License.
 * Installed VS Code Workbench OCt/Pco/Mco/vO and sae/EGa, offset 154745xx.
 * Uses the shipped native WorkbenchCompressibleObjectTree and SplitView.
 * Structural-diff provider branches remain absent when no provider is registered.
 */
import type * as Monaco from "monaco-editor";
import { WorkbenchCompressibleObjectTree, ListService, IListService } from "monaco-editor/platform/list/browser/listService.js";
import { Sizing } from "monaco-editor/base/browser/ui/splitview/splitview.js";
import { NativeMultiDiffSplitView } from "./native-multi-diff-split-view";
import { Event, Emitter } from "monaco-editor/base/common/event.js";
import { compareFileNames } from "monaco-editor/base/common/comparers.js";
import { IconLabel } from "monaco-editor/base/browser/ui/iconLabel/iconLabel.js";
import { URI } from "monaco-editor/base/common/uri.js";
import { basenameOrAuthority, dirname, extUri, ExtUri } from "monaco-editor/base/common/resources.js";
import { posix, win32 } from "monaco-editor/base/common/path.js";
import { normalizeDriveLetter } from "monaco-editor/base/common/labels.js";
import { OS, isWindows } from "monaco-editor/base/common/platform.js";
import { Color } from "monaco-editor/base/common/color.js";
import { autorun } from "monaco-editor/base/common/observableInternal/reactions/autorun.js";
import { observableValue } from "monaco-editor/base/common/observableInternal/observables/observableValue.js";
import { ServiceCollection } from "monaco-editor/platform/instantiation/common/serviceCollection.js";
import { IContextKeyService } from "monaco-editor/platform/contextkey/common/contextkey.js";
import type { MultiDiffEditorWidget } from "monaco-editor/editor/browser/widget/multiDiffEditor/multiDiffEditorWidget.js";
import { nativeCodeFileIconDefinition } from "../lib/native-code-file-icons";
import { useAppStore } from "../stores";
import type { NativeDocumentDiffItemViewModel, NativeMultiDiffViewModel } from "./native-multi-diff-view-model";
import { focusNativeMultiDiffItem, type nativeMultiDiffInstantiation } from "./native-multi-diff-instantiation";

type Disposable = { dispose(): void };
type FileItem = NativeDocumentDiffItemViewModel;
interface Folder { uri: Monaco.Uri; name: string; children: Map<string, Folder>; items: FileItem[] }
interface TreeElement { element: FileItem | Folder; incompressible?: boolean; collapsible?: boolean; collapsed?: boolean; children?: TreeElement[] }
type TreeItem = FileItem | Folder;
interface NativeTreeApi {
  internals: { contextKeyService: { createKey(key: string, value: boolean): unknown }; onDidOpen(listener: (event: { element?: TreeItem; editorOptions: { preserveFocus: boolean } }) => void): Disposable };
  setChildren(element: TreeItem | null, children: TreeElement[]): void;
  hasElement(element: TreeItem): boolean;
  getFocus(): TreeItem[]; getSelection(): TreeItem[];
  setFocus(elements: TreeItem[], event?: UIEvent): void; setSelection(elements: TreeItem[], event?: UIEvent): void;
  focusNext(count?: number, loop?: boolean, event?: UIEvent): void; focusPrevious(count?: number, loop?: boolean, event?: UIEvent): void;
  focusFirst(event?: UIEvent): void; focusLast(event?: UIEvent): void;
  focusNextPage(event?: UIEvent): Promise<void>; focusPreviousPage(event?: UIEvent): Promise<void>;
  collapse(element: TreeItem): boolean; expand(element: TreeItem): boolean; toggleCollapsed(element: TreeItem): boolean;
  getParentElement(element: TreeItem): TreeItem | null; getFirstElementChild(element: TreeItem): TreeItem | null;
  reveal(element: TreeItem): void; layout(height: number, width: number): void; domFocus(): void; dispose(): void;
}
interface NativeTreeAnchorInternals {
  eventBufferer: { bufferEvents(callback: () => void): void };
  model: { getNode(element: TreeItem): { element: TreeItem }; getListIndex(element: TreeItem): number };
  anchor: { set(elements: Array<{ element: TreeItem }>): void };
  view: { setAnchor(index: number | undefined, fromApi?: boolean): void };
}
const NativeWorkbenchTree = WorkbenchCompressibleObjectTree as unknown as new (...args: unknown[]) => NativeTreeApi;
/** Installed AbstractTree.setAnchor, offset 2898397; absent from shipped Monaco. */
class NativeMultiDiffObjectTree extends NativeWorkbenchTree {
  setAnchor(element: TreeItem | undefined) {
    const source = this as unknown as NativeTreeAnchorInternals;
    if (element === undefined) return source.view.setAnchor(undefined);
    source.eventBufferer.bufferEvents(() => {
      const node = source.model.getNode(element); source.anchor.set([node]);
      const index = source.model.getListIndex(element);
      if (index > -1) source.view.setAnchor(index, true);
    });
  }
}
export type FileListViewMode = "list" | "tree";
export type FileListPosition = "left" | "right";
export const nativeMultiDiffStorageKeys = {
  hidden: "multiDiffEditor.fileListHidden", viewMode: "multiDiffEditor.fileListViewMode",
  position: "multiDiffEditor.fileListPosition", width: "multiDiffEditor.fileListWidth",
} as const;
const changed = new Emitter<string>();
export const nativeMultiDiffStorage = {
  get(key: string, _scope?: number, fallback?: string) { return localStorage.getItem(key) ?? fallback; },
  getBoolean(key: string, _scope?: number, fallback = false) { const value = localStorage.getItem(key); return value === null ? fallback : value === "true"; },
  getNumber(key: string, _scope?: number, fallback = 0) { const value = localStorage.getItem(key); return value !== null && Number.isFinite(Number(value)) ? Number(value) : fallback; },
  store(key: string, value: unknown, _scope?: number, _target?: number) { localStorage.setItem(key, String(value)); changed.fire(key); },
  remove(key: string, _scope?: number) { localStorage.removeItem(key); changed.fire(key); },
  onDidChangeValue(_scope: number, key: string, _disposables?: unknown) { return (listener: () => void) => changed.event(value => { if (value === key) listener(); }); },
};

const resource = (item: FileItem) => item.modifiedUri ?? item.originalUri!;
const isFolder = (item: FileItem | Folder): item is Folder => "children" in item;
export function nativeMultiDiffFileStatus(item: Pick<FileItem, "originalUri" | "modifiedUri">) {
  if (item.modifiedUri && item.originalUri && item.modifiedUri.path !== item.originalUri.path) return "renamed";
  return item.modifiedUri ? item.originalUri ? "modified" : "added" : "deleted";
}
const statusLetter = { added: "A", deleted: "D", modified: "M", renamed: "R" };
// sae's list order and tree's folders-before-files traversal.
export function orderNativeMultiDiffItems(items: readonly FileItem[], mode: FileListViewMode): FileItem[] {
  if (mode === "list") return [...items].sort((a, b) => {
    const left = resource(a).path.split("/"), right = resource(b).path.split("/");
    for (let index = 0; ; index++) {
      const leftFile = index === left.length - 1, rightFile = index === right.length - 1;
      if (leftFile && rightFile) return compareFileNames(left[index], right[index]);
      if (leftFile) return -1; if (rightFile) return 1;
      const leftPart = left[index].toLowerCase(), rightPart = right[index].toLowerCase();
      if (leftPart !== rightPart) return leftPart < rightPart ? -1 : 1;
    }
  });
  const compare = (a: FileItem, b: FileItem) => {
    const left = resource(a).path.split("/"), right = resource(b).path.split("/");
    for (let index = 0; index < Math.min(left.length, right.length); index++) {
      if (left[index] === right[index]) continue;
      const leftFolder = index < left.length - 1, rightFolder = index < right.length - 1;
      return leftFolder !== rightFolder ? leftFolder ? -1 : 1 : compareFileNames(left[index], right[index]);
    }
    return left.length - right.length;
  };
  return [...items].sort(compare);
}
function fileListElements(items: readonly FileItem[], mode: FileListViewMode): TreeElement[] {
  const ordered = orderNativeMultiDiffItems(items, mode);
  const file = (element: FileItem): TreeElement => ({ element, incompressible: true, collapsible: false });
  if (mode === "list" || ordered.length === 0) return ordered.map(file);
  const paths = ordered.map(item => resource(item).path.split("/").slice(0, -1));
  let common = paths[0];
  for (const path of paths) { let length = 0; while (length < common.length && common[length] === path[length]) length++; common = common.slice(0, length); }
  const rootUri = resource(ordered[0]).with({ path: common.join("/") || "/", query: "", fragment: "" });
  const root: Folder = { uri: rootUri, name: "", children: new Map(), items: [] };
  for (const item of ordered) {
    const parts = resource(item).path.split("/").slice(common.length, -1).filter(Boolean); let parent = root;
    for (const name of parts) {
      let child = parent.children.get(name);
      if (!child) { child = { uri: rootUri.with({ path: `${parent.uri.path.replace(/\/$/, "")}/${name}` }), name, children: new Map(), items: [] }; parent.children.set(name, child); }
      parent = child;
    }
    parent.items.push(item);
  }
  const children = (folder: Folder): TreeElement[] => [...folder.children.values()].map<TreeElement>(element => ({ element, children: children(element), collapsed: false })).concat(folder.items.map(file));
  return children(root);
}

/* Installed getPathLabel QJn/zVs, offsets 3243723/3244132. The existing store
 * provides the single workspace folder; URI and path operations remain native.
 * No home formatter or multiple-workspace-folder service is registered here.
 */
const labelExtUri = OS === 3 ? extUri : new ExtUri(() => true);
function nativeMultiDiffUriLabel(uri: Monaco.Uri, relative = false) {
  const paths = OS === 1 ? win32 : posix;
  if (relative) {
    const root = useAppStore.getState().workingDirectory;
    if (root) {
      const folder = URI.file(root);
      let resource = uri;
      if (resource.scheme !== folder.scheme && resource.path[0] === posix.sep && resource.path[1] !== posix.sep) resource = folder.with({ path: resource.path });
      if (labelExtUri.isEqualOrParent(resource, folder)) {
        const label = labelExtUri.isEqual(folder, resource) ? "" : labelExtUri.relativePath(folder, resource) ?? "";
        return label ? paths.normalize(label) : label;
      }
    }
  }
  let label = uri.fsPath;
  if (OS === 1 && !isWindows) label = label.replace(/\//g, "\\");
  else if (OS !== 1 && isWindows) label = label.replace(/\\/g, "/");
  return paths.normalize(normalizeDriveLetter(label, OS === 1));
}

/** Installed ResourceLabel k8t.setFile/render (5960699), using native IconLabel. */
export function createNativeMultiDiffResourceLabel(element: HTMLElement) {
  const label = new IconLabel(element);
  const glyph = document.createElement("span"); glyph.setAttribute("aria-hidden", "true");
  label.element.prepend(glyph);
  return {
    setUri(uri?: Monaco.Uri, options?: { strikethrough?: boolean; hidePath?: boolean; name?: string; folder?: boolean; title?: string }) {
      if (!uri) { label.setLabel(""); glyph.hidden = true; return; }
      const name = options?.name ?? normalizeDriveLetter(basenameOrAuthority(uri));
      const icon = nativeCodeFileIconDefinition(name, useAppStore.getState().resolvedTheme === "light");
      glyph.hidden = false; glyph.className = options?.folder ? "codicon codicon-folder" : "mc-file-icon mc-code-file-icon";
      glyph.style.color = options?.folder ? "" : icon.color || "";
      if (!options?.folder) glyph.style.setProperty("--mc-code-file-icon-character", JSON.stringify(icon.character));
      const path = options?.hidePath ? undefined : nativeMultiDiffUriLabel(dirname(uri), true);
      label.setLabel(name, path && path !== "." ? path : undefined, { title: options?.title ?? nativeMultiDiffUriLabel(uri), strikethrough: options?.strikethrough });
    }, dispose() { label.dispose(); label.element.remove(); },
  };
}

class NativeMultiDiffFileList {
  readonly tree: NativeMultiDiffObjectTree;
  private disposables: Disposable[] = [];
  private renderedItems?: readonly FileItem[];
  private renderedMode?: FileListViewMode;
  constructor(element: HTMLElement, private widget: MultiDiffEditorWidget, private viewModel: () => NativeMultiDiffViewModel | undefined, private mode: () => FileListViewMode, instantiation: ReturnType<typeof nativeMultiDiffInstantiation>, ariaLabel: string) {
    const fileRenderer = {
      templateId: "multiDiffEditorFileListFile",
      renderTemplate(container: HTMLElement) {
        container.classList.add("multi-diff-file-list-item");
        const label = createNativeMultiDiffResourceLabel(container);
        const status = document.createElement("div"); status.className = "multi-diff-file-list-item-status"; container.append(status);
        return { label, status };
      },
      renderElement: (node: { element: FileItem }, _index: number, template: any) => {
        const item = node.element, status = nativeMultiDiffFileStatus(item), uri = resource(item);
        template.label.setUri(uri, { hidePath: this.mode() === "tree", strikethrough: status === "deleted", title: status === "renamed" && item.originalUri ? `${nativeMultiDiffUriLabel(uri, true)} ← ${nativeMultiDiffUriLabel(item.originalUri, true)}` : undefined });
        template.status.textContent = statusLetter[status]; template.status.dataset.status = status;
      },
      renderCompressedElements() { throw new Error("Files are incompressible"); },
      disposeTemplate(template: any) { template.label.dispose(); },
    };
    const folderRenderer = {
      templateId: "multiDiffEditorFileListFolder",
      renderTemplate: (container: HTMLElement) => createNativeMultiDiffResourceLabel(container),
      renderElement: (node: { element: Folder }, _index: number, label: any) => label.setUri(node.element.uri, { name: node.element.name, folder: true, hidePath: true }),
      renderCompressedElements: (node: { element: { elements: Folder[] } }, _index: number, label: any) => { const folders = node.element.elements; label.setUri(folders.at(-1)!.uri, { name: folders.map(folder => folder.name).join("/"), folder: true, hidePath: true }); },
      disposeTemplate: (label: any) => label.dispose(),
    };
    this.tree = instantiation.createInstance(NativeMultiDiffObjectTree, "MultiDiffEditorFileList", element, { getHeight: () => 22, getTemplateId: (item: FileItem | Folder) => isFolder(item) ? folderRenderer.templateId : fileRenderer.templateId }, [fileRenderer, folderRenderer], {
      identityProvider: { getId: (item: FileItem | Folder) => isFolder(item) ? `folder:${item.uri.toString()}` : item.getKey() },
      keyboardNavigationLabelProvider: { getKeyboardNavigationLabel: (item: FileItem | Folder) => isFolder(item) ? item.name : resource(item).path.split("/").pop(), getCompressedNodeKeyboardNavigationLabel: (items: Folder[]) => items.map(item => item.name).join("/") },
      accessibilityProvider: { getWidgetAriaLabel: () => ariaLabel, getAriaLabel: (item: FileItem | Folder) => isFolder(item) ? item.uri.path : `${resource(item).path}, ${nativeMultiDiffFileStatus(item)}` },
      multipleSelectionSupport: false, horizontalScrolling: false, hideTwistiesOfChildlessElements: false,
      expandOnlyOnTwistieClick: (item: FileItem | Folder) => !isFolder(item),
    });
    this.tree.internals.contextKeyService.createKey("multiDiffEditorFileListFocus", true);
    this.disposables.push(this.tree.internals.onDidOpen(event => {
      const item = event.element; if (!item || isFolder(item) || !this.viewModel()?.items.get().includes(item)) return;
      if (!event.editorOptions.preserveFocus) item.collapsed.set(false, undefined);
      this.widget._widgetImpl.get().reveal({ original: item.originalUri, modified: item.modifiedUri }, { highlight: false });
      if (!event.editorOptions.preserveFocus) this.focusEditor(item);
    }));
    // Native listCommands Qz/RJo. Monaco ships the Workbench tree without the
    // workbench command contributions; dispatch their source handlers locally.
    const keydown = (event: KeyboardEvent) => {
      if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || event.isComposing) return;
      const tree = this.tree, synthetic = new KeyboardEvent("keydown");
      const focused = tree.getFocus(), selection = tree.getSelection();
      const move: Record<string, () => void | Promise<void>> = {
        ArrowDown: () => tree.focusNext(1, false, synthetic), ArrowUp: () => tree.focusPrevious(1, false, synthetic),
        Home: () => tree.focusFirst(synthetic), End: () => tree.focusLast(synthetic), PageDown: () => tree.focusNextPage(synthetic), PageUp: () => tree.focusPreviousPage(synthetic),
        ArrowLeft: () => { const item = focused[0]; if (item && !tree.collapse(item)) { const parent = tree.getParentElement(item); if (parent) tree.setFocus([parent], synthetic); } },
        ArrowRight: () => { const item = focused[0]; if (item && !tree.expand(item)) { const child = tree.getFirstElementChild(item); if (child) tree.setFocus([child], synthetic); } },
      };
      if (event.key === "Enter") {
        // Installed LF (2958985) forces the event even for the same selection.
        Object.assign(synthetic, { preserveFocus: false, pinned: true, __forceEvent: true });
        const item = focused[0]; if (item && isFolder(item)) tree.toggleCollapsed(item);
        tree.setAnchor(item); tree.setSelection(focused, synthetic);
      } else if (move[event.key]) {
        // Source Xta/Qz awaits page navigation before following focus/selection.
        void (async () => {
          await move[event.key](); const next = tree.getFocus();
          const equal = (left: TreeItem[], right: TreeItem[]) => left.length === right.length && left.every((item, index) => item === right[index]);
          if (selection.length <= 1 && equal(selection, focused) && !equal(next, focused)) tree.setSelection(next, synthetic);
          if (next.length) tree.reveal(next[0]); tree.setAnchor(next[0]); tree.domFocus();
        })();
      } else return;
      event.preventDefault(); event.stopPropagation();
    };
    element.addEventListener("keydown", keydown); this.disposables.push({ dispose: () => element.removeEventListener("keydown", keydown) });
  }
  private focusEditor(item: FileItem) {
    focusNativeMultiDiffItem(this.widget, item);
  }
  render() {
    const items: readonly FileItem[] = this.viewModel()?.items.get() ?? [], mode = this.mode();
    if (items === this.renderedItems && mode === this.renderedMode) return false;
    this.renderedItems = items; this.renderedMode = mode;
    this.tree.setChildren(null, fileListElements(items, mode)); return true;
  }
  follow(item?: FileItem, rendered = false) { if (!item || !this.tree.hasElement(item)) { this.tree.setSelection([]); return; } if (rendered || this.tree.getSelection()[0] !== item) { this.tree.setSelection([item]); this.tree.setFocus([item]); this.tree.reveal(item); } }
  layout(height: number, width: number) { this.tree.layout(height, width); }
  focus() { if (!this.tree.getFocus().length) { const selected = this.tree.getSelection(); selected.length ? this.tree.setFocus(selected) : this.tree.focusFirst(); } this.tree.domFocus(); }
  dispose() { this.disposables.forEach(disposable => disposable.dispose()); this.tree.dispose(); }
}

export class NativeMultiDiffWithFileList {
  readonly visible = observableValue(this, !nativeMultiDiffStorage.getBoolean(nativeMultiDiffStorageKeys.hidden));
  readonly viewMode = observableValue(this, nativeMultiDiffStorage.get(nativeMultiDiffStorageKeys.viewMode) === "tree" ? "tree" : "list");
  readonly position = observableValue(this, nativeMultiDiffStorage.get(nativeMultiDiffStorageKeys.position) === "left" ? "left" : "right");
  private readonly split: NativeMultiDiffSplitView;
  private readonly files: HTMLElement;
  private fileList?: NativeMultiDiffFileList;
  private width = 0; private height = 0; private index = 1;
  private preferred = nativeMultiDiffStorage.getNumber(nativeMultiDiffStorageKeys.width, 0, 260);
  private disposables: Disposable[] = [];
  private readonly model = observableValue(this, undefined);
  constructor(element: HTMLElement, readonly widget: MultiDiffEditorWidget, editorElement: HTMLElement, instantiation: any, ariaLabel: string) {
    element.classList.add("multi-diff-editor-with-file-list");
    this.files = document.createElement("div"); this.files.className = "multi-diff-editor-with-file-list-files";
    editorElement.classList.add("multi-diff-editor-with-file-list-editor");
    this.split = new NativeMultiDiffSplitView(element, { orientation: 1, proportionalLayout: false });
    const owner = this;
    this.split.addView({ element: editorElement, get minimumSize() { return owner.visible.get() ? Math.max(0, Math.min(400, owner.width - 160)) : 0; }, maximumSize: Infinity, priority: 2, onDidChange: Event.None,
      layout: (width: number, _offset: number, height: number) => widget._dimension.set({ width, height: height ?? 0 }, undefined) }, Sizing.Distribute, undefined, true);
    this.split.addView({ element: this.files, minimumSize: 160, maximumSize: Infinity, priority: 1, onDidChange: Event.None,
      layout: (width: number, _offset: number, height: number) => this.fileList?.layout(height ?? 0, width) }, Sizing.Invisible(this.preferred), undefined, true);
    const services = new ServiceCollection([IListService, new ListService()]);
    const child = instantiation.createChild(services); this.disposables.push(child);
    this.disposables.push(this.split.onDidSashChange(() => { this.preferred = this.split.getViewSize(this.index); nativeMultiDiffStorage.store(nativeMultiDiffStorageKeys.width, this.preferred); }));
    this.disposables.push(this.split.onDidSashReset(() => { this.preferred = 260; this.restoreWidth(); nativeMultiDiffStorage.remove(nativeMultiDiffStorageKeys.width); }));
    const watch = (key: string, target: any, read: () => unknown) => this.disposables.push(nativeMultiDiffStorage.onDidChangeValue(0, key)(() => target.set(read(), undefined)));
    watch(nativeMultiDiffStorageKeys.hidden, this.visible, () => !nativeMultiDiffStorage.getBoolean(nativeMultiDiffStorageKeys.hidden));
    watch(nativeMultiDiffStorageKeys.viewMode, this.viewMode, () => nativeMultiDiffStorage.get(nativeMultiDiffStorageKeys.viewMode) === "tree" ? "tree" : "list");
    watch(nativeMultiDiffStorageKeys.position, this.position, () => nativeMultiDiffStorage.get(nativeMultiDiffStorageKeys.position) === "left" ? "left" : "right");
    this.disposables.push(autorun(reader => {
      const index = this.position.read(reader) === "left" ? 0 : 1;
      if (index !== this.index) { const focused = this.files.contains(document.activeElement); const old = this.index; this.index = index; this.split.moveView(old, index); this.restoreWidth(); if (focused) this.fileList?.focus(); }
    }));
    this.disposables.push(autorun(reader => {
      const visible = this.visible.read(reader);
      if (visible && !this.fileList) this.fileList = new NativeMultiDiffFileList(this.files, widget, () => this.model.get(), () => this.viewMode.get(), child, ariaLabel);
      if (!visible && this.fileList) { this.fileList.dispose(); this.fileList = undefined; }
      if (this.split.isViewVisible(this.index) !== visible) { this.split.setViewVisible(this.index, visible); this.restoreWidth(); }
      const model = this.model.read(reader); this.viewMode.read(reader);
      if (model) { const ordered = orderNativeMultiDiffItems(model.items.read(reader), this.viewMode.get()); if (ordered.some((item, index) => model.items.get()[index] !== item)) model.items.set(ordered, undefined); }
      const rendered = this.fileList?.render(); this.fileList?.layout(this.height, this.split.getViewSize(this.index));
      this.fileList?.follow(model?.activeDiffItem.read(reader) ?? model?.items.read(reader)[0], rendered);
    }));
  }
  setViewModel(model: NativeMultiDiffViewModel) { this.model.set(model, undefined); }
  focusFileList() { if (!this.visible.get()) nativeMultiDiffStorage.remove(nativeMultiDiffStorageKeys.hidden); this.fileList?.focus(); }
  private restoreWidth() { if (this.split.isViewVisible(this.index) && this.split.getViewSize(this.index) !== this.preferred) this.split.resizeView(this.index, this.preferred); }
  layout(width: number, height: number) { this.width = width; this.height = height; this.split.layout(width, height); this.restoreWidth(); }
  style() { const border = getComputedStyle(document.documentElement).getPropertyValue("--vscode-panel-border").trim(); this.split.style({ separatorBorder: Color.fromHex(border || "#00000000") }); }
  dispose() { this.fileList?.dispose(); this.disposables.forEach(disposable => disposable.dispose()); this.split.dispose(); }
}
