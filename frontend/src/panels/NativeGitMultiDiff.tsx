import { useEffect, useRef, useState } from "react";
import type * as Monaco from "monaco-editor";
import { StandaloneServices, StandaloneCommandService } from "monaco-editor/editor/standalone/browser/standaloneServices.js";
import { IInstantiationService } from "monaco-editor/platform/instantiation/common/instantiation.js";
import type { MultiDiffEditorWidget } from "monaco-editor/editor/browser/widget/multiDiffEditor/multiDiffEditorWidget.js";
import { ServiceCollection } from "monaco-editor/platform/instantiation/common/serviceCollection.js";
import { IContextKeyService } from "monaco-editor/platform/contextkey/common/contextkey.js";
import { createDecorator } from "monaco-editor/platform/instantiation/common/instantiation.js";
import { ICommandService } from "monaco-editor/platform/commands/common/commands.js";
import { IMenuService } from "monaco-editor/platform/actions/common/actions.js";
import { MenuService } from "monaco-editor/platform/actions/common/menuService.js";
import { authHeaders, errorMessageFromResponseText, fetchWithTimeout } from "../protocol/api";
import { NativeMultiDiffWithFileList, createNativeMultiDiffResourceLabel, nativeMultiDiffStorage } from "./native-multi-diff-file-list";
import { bindNativeMultiDiffController, registerNativeMultiDiffActions, nativeMultiDiffEditorServiceId, type NativeMultiDiffController } from "./NativeGitMultiDiffTitle";
import { useAppStore } from "../stores";
import { useI18n } from "../i18n";
import { configureMiniCodeMonacoWorkers } from "./monaco-language-services";
import { defineMiniCodeMonacoTheme, miniCodeMonacoThemeName } from "./monaco-theme";
import { NativeMultiDiffViewModel, type NativeDiffDocument } from "./native-multi-diff-view-model";
import { nativeGitComparisonUrl, readNativeGitComparisonFiles, openNativeGitResource, type NativeGitComparison, type NativeGitComparisonFile } from "./native-git-comparison";
import { nativeMultiDiffInstantiation, nativeMultiDiffVariantConfiguration } from "./native-multi-diff-instantiation";
import { observeNativeMultiDiffConfiguration } from "./native-multi-diff-configuration";
import { createNativeMultiDiffSplitRatio } from "./native-multi-diff-split-ratio";
import { NativeConfiguredMultiDiffWidget } from "./native-configured-multi-diff-widget";
import { autorun } from "monaco-editor/base/common/observableInternal/reactions/autorun.js";
import "./NativeGitMultiDiff.css";

/** The shipped native virtualized MultiDiff widget and DiffEditorViewModels. */
export function NativeGitMultiDiff({ comparison }: { comparison: NativeGitComparison }) {
  const host = useRef<HTMLDivElement>(null);
  const { t, locale } = useI18n();
  const theme = useAppStore(state => state.resolvedTheme);
  const [error, setError] = useState("");
  useEffect(() => {
    const controller = new AbortController();
    const models: Monaco.editor.ITextModel[] = [];
    const viewModels: NativeMultiDiffViewModel[] = [];
    let native: MultiDiffEditorWidget | undefined;
    let resize: ResizeObserver | undefined;
    let layout: NativeMultiDiffWithFileList | undefined;
    let binding: { dispose(): void } | undefined;
    let resolved: NativeMultiDiffViewModel | undefined;
    let instantiation: ReturnType<typeof nativeMultiDiffInstantiation> | undefined;
    const scopedDisposables: Array<{ dispose(): void }> = [];
    const resources = new Map<string, { file: NativeGitComparisonFile; side: "old" | "new" }>();
    const current = () => !controller.signal.aborted && useAppStore.getState().appMode === "code" && useAppStore.getState().conversationId === comparison.conversationId && useAppStore.getState().workingDirectory === comparison.workspaceRoot;
    const unsubscribe = useAppStore.subscribe(() => { if (!current()) controller.abort(); });
    const read = async <T,>(target: URL): Promise<T> => {
      const response = await fetchWithTimeout(target, { headers: authHeaders(), signal: controller.signal });
      if (!response.ok) throw new Error(errorMessageFromResponseText(await response.text(), response.statusText));
      return response.json() as Promise<T>;
    };
    setError("");
    configureMiniCodeMonacoWorkers();
    void (async () => {
      const [monaco, files] = await Promise.all([import("./monaco-runtime"), comparison.files ?? readNativeGitComparisonFiles(comparison, controller.signal)]);
      if (!current() || !host.current) return;
      defineMiniCodeMonacoTheme(monaco, useAppStore.getState().resolvedTheme);
      registerNativeMultiDiffActions(locale);
      const context = StandaloneServices.get<{ createScoped(element: HTMLElement): { createKey(key: string, value: string): unknown; dispose(): void } }>(IContextKeyService).createScoped(host.current);
      context.createKey("activeEditor", "multiDiffEditor"); scopedDisposables.push(context);
      const editorService: { activeEditorPane?: NativeMultiDiffController } = {};
      const services = new ServiceCollection([IContextKeyService, context], [nativeMultiDiffEditorServiceId, editorService], [createDecorator("storageService"), nativeMultiDiffStorage]);
      const configuration = observeNativeMultiDiffConfiguration(); scopedDisposables.push(configuration);
      const ratio = createNativeMultiDiffSplitRatio(configuration.enabled);
      instantiation = nativeMultiDiffInstantiation(StandaloneServices.get(IInstantiationService), locale === "en-US" ? "Binary file changed" : "二进制文件已更改", configuration.variant, locale === "en-US" ? "Open Diff" : "打开差异", services, { ratio, sideBySide: configuration.sideBySide, automatic: configuration.automatic });
      services.set(ICommandService, new StandaloneCommandService(instantiation));
      const menus = instantiation.createInstance(MenuService); services.set(IMenuService, menus); scopedDisposables.push(menus);
      const viewModel = new NativeMultiDiffViewModel([], instantiation);
      viewModels.push(viewModel);
      const editorElement = document.createElement("div");
      const widget = new NativeConfiguredMultiDiffWidget(editorElement, {
        headerClickToCollapse: nativeMultiDiffVariantConfiguration(configuration.variant.get()).headerClickToCollapse,
        createResourceLabel: createNativeMultiDiffResourceLabel,
        openDiffEditor: (original: Monaco.Uri, modified: Monaco.Uri) => {
          const entry = resources.get(modified.toString()) ?? resources.get(original.toString());
          if (entry && current()) openNativeGitResource({ comparison, file: entry.file, kind: "diff", title: `${(entry.file.old_path || entry.file.path).split("/").at(-1)} ↔ ${entry.file.path.split("/").at(-1)}` });
        },
      }, instantiation, configuration.variant.get(), ratio);
      native = widget;
      scopedDisposables.push(autorun(reader => widget.setVariant(configuration.variant.read(reader))));
      layout = new NativeMultiDiffWithFileList(host.current, native, editorElement, instantiation, locale === "en-US" ? "Files" : "文件");
      layout.style();
      const pane: NativeMultiDiffController = { host: host.current, widget: native, layout, viewModel: () => resolved, openFile: uri => {
        const entry = resources.get(uri.toString());
        if (entry && current()) openNativeGitResource({ comparison, file: entry.file, kind: "file", side: entry.side, title: (entry.side === "old" ? entry.file.old_path || entry.file.path : entry.file.path).split("/").at(-1)! });
      } };
      editorService.activeEditorPane = pane; binding = bindNativeMultiDiffController(comparison, pane);
      viewModel.isLoading.set(true, undefined); native._viewModel.set(viewModel, undefined);
      resize = new ResizeObserver(() => { if (host.current) layout?.layout(host.current.clientWidth, host.current.clientHeight); });
      resize.observe(host.current);
      layout.layout(host.current.clientWidth, host.current.clientHeight);
      const documents = await Promise.all(files.map(async file => {
        // Current native Gp/Q_e uses synthetic empty text models for binary rows,
        // while URI-bearing document items keep textModel undefined.
        const [old, modified] = file.is_binary ? [{ content: "" }, { content: "" }] : await Promise.all([
          read<{ content: string }>(nativeGitComparisonUrl(comparison, "file", file.path, "old")),
          read<{ content: string }>(nativeGitComparisonUrl(comparison, "file", file.path, "new")),
        ]);
        if (!current()) return undefined;
        const originalUri = monaco.Uri.from({ scheme: "git", path: `/${file.old_path || file.path}`, query: `${comparison.baseRef ?? comparison.commitHash + "^"}-${crypto.randomUUID()}` });
        const modifiedUri = monaco.Uri.from({ scheme: "git", path: `/${file.path}`, query: `${comparison.commitHash}-${crypto.randomUUID()}` });
        const originalModel = monaco.editor.createModel(old.content, undefined, originalUri);
        const modifiedModel = monaco.editor.createModel(modified.content, undefined, modifiedUri);
        resources.set(originalUri.toString(), { file, side: "old" }); resources.set(modifiedUri.toString(), { file, side: "new" });
        models.push(originalModel, modifiedModel);
        return { original: file.status === "A" ? undefined : { uri: originalUri, textModel: file.is_binary ? undefined : originalModel }, modified: file.status === "D" ? undefined : { uri: modifiedUri, textModel: file.is_binary ? undefined : modifiedModel }, originalModel, modifiedModel,
          options: { readOnly: true, originalEditable: false, hideOriginalLineNumbers: true, fontSize: 12, lineHeight: 0, glyphMargin: true, lineNumbersMinChars: 3, lineDecorationsWidth: 10, padding: { top: 0, bottom: 0 }, minimap: { enabled: false }, renderSideBySide: true } } satisfies NativeDiffDocument;
      }));
      if (!current()) return;
      resolved = new NativeMultiDiffViewModel(documents.filter((document): document is NonNullable<typeof document> => Boolean(document)), instantiation);
      viewModels.push(resolved); native._viewModel.set(resolved, undefined); layout.setViewModel(resolved);
    })().catch(reason => { if (current()) setError(reason instanceof Error ? reason.message : String(reason)); });
    return () => {
      controller.abort(); unsubscribe(); resize?.disconnect();
      binding?.dispose(); layout?.dispose(); native?.dispose(); viewModels.forEach(viewModel => viewModel.dispose()); models.forEach(model => model.dispose());
      scopedDisposables.forEach(disposable => disposable.dispose());
      instantiation?.dispose();
    };
  }, [comparison, locale]);
  useEffect(() => {
    let disposed = false;
    void import("./monaco-runtime").then(async monaco => { await defineMiniCodeMonacoTheme(monaco, theme); if (!disposed) monaco.editor.setTheme(miniCodeMonacoThemeName(theme)); });
    return () => { disposed = true; };
  }, [theme]);
  return <div className="mc-native-git-multidiff" role="region" aria-label={comparison.title}>{error ? <p role="alert">{error}</p> : <div ref={host} className="mc-native-git-multidiff-host" aria-label={t("更改")} />}</div>;
}
