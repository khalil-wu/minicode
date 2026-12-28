/*---------------------------------------------------------------------------------------------
 * Copyright (c) Microsoft Corporation. All rights reserved.
 * Licensed under the MIT License.
 *--------------------------------------------------------------------------------------------*/
// Installed VS Code 1.149.0 M7o (6617054), Gp._createModel (5273390),
// and Q_e/E3t resolve live SCM resources through TextModelService references.
// The existing workspace protocol supplies Git and TextFile service reads.
import { useEffect, useRef, useState } from "react";
import type * as Monaco from "monaco-editor";
import { StandaloneServices, StandaloneCommandService } from "monaco-editor/editor/standalone/browser/standaloneServices.js";
import { IInstantiationService, createDecorator } from "monaco-editor/platform/instantiation/common/instantiation.js";
import type { MultiDiffEditorWidget } from "monaco-editor/editor/browser/widget/multiDiffEditor/multiDiffEditorWidget.js";
import { ServiceCollection } from "monaco-editor/platform/instantiation/common/serviceCollection.js";
import { IContextKeyService } from "monaco-editor/platform/contextkey/common/contextkey.js";
import { ICommandService } from "monaco-editor/platform/commands/common/commands.js";
import { IMenuService } from "monaco-editor/platform/actions/common/actions.js";
import { MenuService } from "monaco-editor/platform/actions/common/menuService.js";
import { autorun } from "monaco-editor/base/common/observableInternal/reactions/autorun.js";
import { authHeaders, errorMessageFromResponseText, fetchWithTimeout } from "../protocol/api";
import { readWorkspaceFile } from "../protocol/workspace";
import { workspaceFileOwner } from "../protocol/workspace-owner";
import { useAppStore } from "../stores";
import type { EditorTab } from "../stores/types";
import { nativeTextFileWorkingCopies, type NativeTextFileWorkingCopy } from "../stores/native-text-file-working-copies";
import { useI18n } from "../i18n";
import { configureMiniCodeMonacoWorkers, editorModelUri, loadMiniCodeLanguageServices } from "./monaco-language-services";
import { guessEditorLanguage, loadEditorLanguages } from "./editor-languages";
import { defineMiniCodeMonacoTheme, miniCodeMonacoThemeName } from "./monaco-theme";
import { NativeMultiDiffWithFileList, createNativeMultiDiffResourceLabel, nativeMultiDiffStorage } from "./native-multi-diff-file-list";
import { bindNativeMultiDiffController, registerNativeMultiDiffActions, nativeMultiDiffEditorServiceId, type NativeMultiDiffController } from "./NativeGitMultiDiffTitle";
import { NativeMultiDiffViewModel, NativeDocumentDiffItemViewModel, type NativeDiffDocument } from "./native-multi-diff-view-model";
import { nativeMultiDiffInstantiation, nativeMultiDiffVariantConfiguration } from "./native-multi-diff-instantiation";
import { observeNativeMultiDiffConfiguration } from "./native-multi-diff-configuration";
import { createNativeMultiDiffSplitRatio } from "./native-multi-diff-split-ratio";
import { NativeConfiguredMultiDiffWidget } from "./native-configured-multi-diff-widget";
import { bindNativeScmWorkingCopies, isNativeScmInputCurrent, nativeScmComparisonUrl, nativeScmResourceUris,
  nativeScmWorkingCopies, openNativeScmResource, readNativeScmResources, type NativeScmMultiDiffInput, type NativeScmResource } from "./native-scm-multi-diff-input";
import "./NativeGitMultiDiff.css";

type Disposable = { dispose(): void };
type TextReference = Disposable & { model: Monaco.editor.ITextModel; copy?: NativeTextFileWorkingCopy };
type ResourceEntry = { resource: NativeScmResource; item: NativeDocumentDiffItemViewModel; references: TextReference[] };
// Git models, like TextModelResolverService references, are shared by URI.
const gitReferences = new Map<string, { model: Monaco.editor.ITextModel; count: number }>();

export function NativeScmMultiDiff({ input, beforeMount }: { input: NativeScmMultiDiffInput; beforeMount?: (monaco: typeof import("./monaco-runtime")) => void }) {
  const host = useRef<HTMLDivElement>(null);
  const beforeMountRef = useRef(beforeMount); beforeMountRef.current = beforeMount;
  const { t, locale } = useI18n();
  const theme = useAppStore(state => state.resolvedTheme);
  const [error, setError] = useState("");
  useEffect(() => {
    const controller = new AbortController();
    const entries = new Map<string, ResourceEntry>();
    const scopedDisposables: Disposable[] = [];
    let native: MultiDiffEditorWidget | undefined, layout: NativeMultiDiffWithFileList | undefined;
    let resize: ResizeObserver | undefined, resolved: NativeMultiDiffViewModel | undefined;
    let instantiation: ReturnType<typeof nativeMultiDiffInstantiation> | undefined;
    let refresh: (() => Promise<void>) | undefined, refreshAgain = false;
    const current = () => !controller.signal.aborted && isNativeScmInputCurrent(input);
    const copies = () => [...entries.values()].flatMap(entry => entry.references.flatMap(reference => reference.copy ? [reference.copy] : []));
    const syncDirty = () => {
      if (!current()) return;
      const dirty = nativeScmWorkingCopies(input).some(copy => copy.isDirty());
      const state = useAppStore.getState(), tab = state.editorTabs.find(tab => tab.scmMultiDiffInput === input);
      if (tab && Boolean(tab.nativeDirty) !== dirty) useAppStore.setState({ editorTabs: state.editorTabs.map(value => value === tab ? { ...value, nativeDirty: dirty || undefined } : value) });
    };
    scopedDisposables.push(bindNativeScmWorkingCopies(input, copies), nativeTextFileWorkingCopies.onDidChange(syncDirty));
    const unsubscribe = useAppStore.subscribe((state, before) => {
      if (!current()) { controller.abort(); return; }
      if (state.gitOverviewInvalidation !== before.gitOverviewInvalidation || state.fileChanges !== before.fileChanges) {
        if (refresh) void refresh(); else refreshAgain = true;
      }
    });
    const readGit = async (resource: NativeScmResource, side: "old" | "new") => {
      const response = await fetchWithTimeout(nativeScmComparisonUrl(input, "file", resource.path, side, side === "old" && resource.status === "D"), { headers: authHeaders(), signal: controller.signal });
      if (!response.ok) throw new Error(errorMessageFromResponseText(await response.text(), response.statusText));
      return (await response.json() as { content: string }).content;
    };
    setError(""); configureMiniCodeMonacoWorkers();
    void (async () => {
      const monaco = await import("./monaco-runtime");
      await Promise.all([loadMiniCodeLanguageServices(), loadEditorLanguages()]);
      if (!current() || !host.current) return;
      beforeMountRef.current?.(monaco);
      defineMiniCodeMonacoTheme(monaco, useAppStore.getState().resolvedTheme); registerNativeMultiDiffActions(locale);
      const context = StandaloneServices.get<{ createScoped(element: HTMLElement): { createKey(key: string, value: string): unknown; dispose(): void } }>(IContextKeyService).createScoped(host.current);
      context.createKey("activeEditor", "multiDiffEditor"); context.createKey("scmResourceGroup", input.resourceGroupId); context.createKey("scmProvider", "git"); scopedDisposables.push(context);
      const editorService: { activeEditorPane?: NativeMultiDiffController } = {};
      const services = new ServiceCollection([IContextKeyService, context], [nativeMultiDiffEditorServiceId, editorService], [createDecorator("storageService"), nativeMultiDiffStorage]);
      const configuration = observeNativeMultiDiffConfiguration(); scopedDisposables.push(configuration);
      const ratio = createNativeMultiDiffSplitRatio(configuration.enabled);
      instantiation = nativeMultiDiffInstantiation(StandaloneServices.get(IInstantiationService), locale === "en-US" ? "Binary file changed" : "二进制文件已更改", configuration.variant, locale === "en-US" ? "Open Diff" : "打开差异", services, { ratio, sideBySide: configuration.sideBySide, automatic: configuration.automatic });
      services.set(ICommandService, new StandaloneCommandService(instantiation));
      const menus = instantiation.createInstance(MenuService); services.set(IMenuService, menus); scopedDisposables.push(menus);
      resolved = new NativeMultiDiffViewModel([], instantiation);
      Object.assign(resolved.contextKeys, { scmResourceGroup: input.resourceGroupId, scmProvider: "git" });
      const findResource = (...uris: Monaco.Uri[]) => [...entries.values()].find(entry => uris.some(uri => entry.item.originalUri?.toString() === uri.toString() || entry.item.modifiedUri?.toString() === uri.toString()))?.resource;
      const editorElement = document.createElement("div");
      const widget = new NativeConfiguredMultiDiffWidget(editorElement, {
        headerClickToCollapse: nativeMultiDiffVariantConfiguration(configuration.variant.get()).headerClickToCollapse,
        createResourceLabel: createNativeMultiDiffResourceLabel,
        openDiffEditor: (original: Monaco.Uri, modified: Monaco.Uri) => { const resource = findResource(modified, original); if (resource && current()) openNativeScmResource(input, resource, true); },
      }, instantiation, configuration.variant.get(), ratio);
      native = widget; scopedDisposables.push(autorun(reader => widget.setVariant(configuration.variant.read(reader))));
      layout = new NativeMultiDiffWithFileList(host.current, native, editorElement, instantiation, locale === "en-US" ? "Files" : "文件"); layout.style();
      const pane: NativeMultiDiffController = { host: host.current, widget: native, layout, viewModel: () => resolved,
        openFile: uri => { const resource = findResource(uri); if (resource && current()) openNativeScmResource(input, resource); } };
      editorService.activeEditorPane = pane; scopedDisposables.push(bindNativeMultiDiffController(input, pane));
      native._viewModel.set(resolved, undefined); layout.setViewModel(resolved);
      resize = new ResizeObserver(() => { if (host.current) layout?.layout(host.current.clientWidth, host.current.clientHeight); }); resize.observe(host.current);
      layout.layout(host.current.clientWidth, host.current.clientHeight);
      const empty = (): TextReference => { const model = monaco.editor.createModel(""); return { model, dispose: () => model.dispose() }; };
      const git = async (uri: Monaco.Uri, resource: NativeScmResource, side: "old" | "new"): Promise<TextReference> => {
        const content = resource.is_binary ? "" : await readGit(resource, side);
        if (!current()) throw new DOMException("Aborted", "AbortError");
        const key = uri.toString(); let reference = gitReferences.get(key);
        if (!reference || reference.model.isDisposed()) { reference = { model: monaco.editor.getModel(uri) ?? monaco.editor.createModel(content, guessEditorLanguage(resource.path), uri), count: 0 }; gitReferences.set(key, reference); }
        if (reference.model.getValue() !== content) reference.model.setValue(content);
        reference.count++; let disposed = false;
        return { model: reference.model, dispose: () => { if (disposed) return; disposed = true; if (--reference.count === 0) { gitReferences.delete(key); reference.model.dispose(); } } };
      };
      const file = async (resource: NativeScmResource): Promise<TextReference> => {
        const workspace = input.captured.workspaceRoot, uri = monaco.Uri.parse(editorModelUri(resource.path, workspace));
        let copy = nativeTextFileWorkingCopies.get(workspace, resource.path);
        if (copy?.pendingResolve) { try { await copy.pendingResolve; } catch { /* TextFileService retries its file read. */ } }
        const version = copy?.versionId;
        const response = !copy?.isDirty() && !copy?.pendingSave ? await readWorkspaceFile(resource.path, workspace, controller.signal, input.captured.owner) : undefined;
        if (!current()) throw new DOMException("Aborted", "AbortError");
        copy = nativeTextFileWorkingCopies.get(workspace, resource.path);
        const opened = useAppStore.getState().editorTabs.find(tab => tab.path === resource.path);
        const tab: EditorTab = copy?.tab ?? opened ?? { id: crypto.randomUUID(), path: resource.path, loading: false, content: response?.content ?? "", original: response?.content ?? "", preview: false };
        const model = monaco.editor.getModel(uri) ?? monaco.editor.createModel(tab.content, tab.language ?? guessEditorLanguage(resource.path), uri);
        const reference = nativeTextFileWorkingCopies.acquireModelReference(workspace, tab, model);
        copy = reference.object;
        if (response && !copy.isDirty() && !copy.pendingSave && (version === undefined || copy.versionId === version)) {
          copy.update({ ...copy.tab, content: response.content, original: response.content, diskContent: response.content,
            contentHash: response.content_hash, byteHash: response.byte_hash, sizeBytes: response.size_bytes ?? response.size,
            encoding: response.encoding, diskEncoding: response.encoding, readOnly: response.read_only, workspaceOwner: workspaceFileOwner(response), loading: false, error: null });
          if (model.getValue() !== response.content) model.setValue(response.content);
        }
        return { model, copy, dispose: () => reference.dispose() };
      };
      let refreshing = false;
      refresh = async () => {
        if (refreshing) { refreshAgain = true; return; }
        refreshing = true;
        try {
          do {
            refreshAgain = false;
            const resources = await readNativeScmResources(input, controller.signal);
            if (!current() || !resolved) return;
            resolved.isLoading.set(entries.size === 0, undefined);
            const title = locale === "en-US" ? `${input.label} (${resources.length} ${resources.length === 1 ? "file" : "files"})` : `${input.label} (${resources.length} 个文件)`;
            if (input.title !== title) { input.title = title; useAppStore.setState(state => ({ editorTabs: state.editorTabs.map(tab => tab.scmMultiDiffInput === input ? { ...tab } : tab) })); }
            const next = await Promise.all(resources.map(async resource => {
              const uris = nativeScmResourceUris(input, resource), key = JSON.stringify([uris.modified?.toString(), uris.original?.toString()]);
              const previous = entries.get(key);
              if (previous && Boolean(previous.resource.is_binary) === Boolean(resource.is_binary)) {
                previous.resource = resource;
                if (!resource.is_binary) {
                  const reloaded = await Promise.allSettled([
                    uris.original ? git(uris.original, resource, "old") : Promise.resolve(undefined),
                    uris.modified ? input.resourceGroupId === "index" ? git(uris.modified, resource, "new") : file(resource) : Promise.resolve(undefined),
                  ]);
                  reloaded.forEach(result => { if (result.status === "fulfilled") result.value?.dispose(); else if (current()) console.error(result.reason); });
                }
                return [key, previous] as const;
              }
              const references: TextReference[] = [];
              try {
                const referencesResult = await Promise.allSettled([
                  uris.original ? git(uris.original, resource, "old") : Promise.resolve(empty()),
                  uris.modified ? resource.is_binary || input.resourceGroupId === "index" ? git(uris.modified, resource, "new") : file(resource) : Promise.resolve(empty()),
                ]);
                references.push(...referencesResult.flatMap(result => result.status === "fulfilled" ? [result.value] : []));
                const failure = referencesResult.find(result => result.status === "rejected");
                if (failure?.status === "rejected") throw failure.reason;
                if (!current()) throw new DOMException("Aborted", "AbortError");
                const [original, modified] = references;
                const document: NativeDiffDocument = { original: uris.original ? { uri: uris.original, textModel: resource.is_binary ? undefined : original.model } : undefined,
                  modified: uris.modified ? { uri: uris.modified, textModel: resource.is_binary ? undefined : modified.model } : undefined,
                  originalModel: original.model, modifiedModel: modified.model,
                  options: { readOnly: !modified.copy || Boolean(modified.copy.tab.readOnly), originalEditable: false, hideOriginalLineNumbers: true,
                    fontSize: 12, lineHeight: 0, glyphMargin: true, lineNumbersMinChars: 3, lineDecorationsWidth: 10, padding: { top: 0, bottom: 0 }, minimap: { enabled: false }, renderSideBySide: true } };
                const entry = { resource, item: new NativeDocumentDiffItemViewModel(document, resolved!, instantiation!), references };
                return [key, entry] as const;
              } catch (failure) { references.forEach(reference => reference.dispose()); if (current()) console.error(failure); return undefined; }
            }));
            if (!current() || !resolved) { next.forEach(value => { if (value && entries.get(value[0]) !== value[1]) { value[1].item.dispose(); value[1].references.forEach(reference => reference.dispose()); } }); return; }
            const values = next.filter((value): value is NonNullable<typeof value> => Boolean(value)), nextEntries = new Map(values);
            resolved.items.set(values.map(([, entry]) => entry.item), undefined); resolved.isLoading.set(false, undefined);
            for (const [key, entry] of entries) if (nextEntries.get(key) !== entry) { entry.item.dispose(); entry.references.forEach(reference => reference.dispose()); }
            entries.clear(); nextEntries.forEach((entry, key) => entries.set(key, entry)); syncDirty();
          } while (refreshAgain && current());
        } catch (failure) { if (current()) setError(failure instanceof Error ? failure.message : String(failure)); }
        finally { refreshing = false; }
      };
      await refresh();
    })().catch(failure => { if (current()) setError(failure instanceof Error ? failure.message : String(failure)); });
    return () => {
      controller.abort(); unsubscribe(); resize?.disconnect();
      scopedDisposables.forEach(disposable => disposable.dispose()); layout?.dispose(); native?.dispose(); resolved?.dispose();
      entries.forEach(entry => entry.references.forEach(reference => reference.dispose())); entries.clear(); instantiation?.dispose();
    };
  }, [input, locale]);
  useEffect(() => {
    let disposed = false;
    void import("./monaco-runtime").then(async monaco => { await defineMiniCodeMonacoTheme(monaco, theme); if (!disposed) monaco.editor.setTheme(miniCodeMonacoThemeName(theme)); });
    return () => { disposed = true; };
  }, [theme]);
  return <div className="mc-native-git-multidiff" role="region" aria-label={input.title}>{error ? <p role="alert">{error}</p> : <div ref={host} className="mc-native-git-multidiff-host" aria-label={t("更改")} />}</div>;
}
