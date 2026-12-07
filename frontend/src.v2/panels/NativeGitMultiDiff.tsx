import { useEffect, useRef, useState } from "react";
import type * as Monaco from "monaco-editor";
import { StandaloneServices } from "monaco-editor/editor/standalone/browser/standaloneServices.js";
import { IInstantiationService } from "monaco-editor/platform/instantiation/common/instantiation.js";
import { MultiDiffEditorWidget } from "monaco-editor/editor/browser/widget/multiDiffEditor/multiDiffEditorWidget.js";
import { authHeaders, errorMessageFromResponseText, fetchWithTimeout } from "../protocol/api";
import { nativeCodeFileIconDefinition } from "../lib/native-code-file-icons";
import { useAppStore } from "../stores";
import { useI18n } from "../i18n";
import { configureMiniCodeMonacoWorkers } from "./monacoLanguageServices";
import { defineMiniCodeMonacoTheme } from "./monacoTheme";
import { NativeMultiDiffViewModel, type NativeDiffDocument } from "./nativeMultiDiffViewModel";
import { nativeGitComparisonUrl, readNativeGitComparisonFiles, type NativeGitComparison } from "./nativeGitComparison";
import { nativeMultiDiffInstantiation } from "./nativeMultiDiffInstantiation";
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
    let instantiation: ReturnType<typeof nativeMultiDiffInstantiation> | undefined;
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
      const [monaco, files] = await Promise.all([import("./monacoRuntime"), comparison.files ?? readNativeGitComparisonFiles(comparison, controller.signal)]);
      if (!current() || !host.current) return;
      defineMiniCodeMonacoTheme(monaco, useAppStore.getState().resolvedTheme);
      instantiation = nativeMultiDiffInstantiation(StandaloneServices.get(IInstantiationService), locale === "en-US" ? "Binary file changed" : "二进制文件已更改");
      const viewModel = new NativeMultiDiffViewModel([], instantiation);
      viewModels.push(viewModel);
      native = new MultiDiffEditorWidget(host.current, {
        headerClickToCollapse: true,
        createResourceLabel: (element: HTMLElement) => ({
          setUri: (uri?: Monaco.Uri, options?: { strikethrough?: boolean }) => {
            element.replaceChildren();
            if (!uri) return;
            const path = uri.path.slice(1);
            const name = path.split("/").pop() || path;
            const icon = nativeCodeFileIconDefinition(name, useAppStore.getState().resolvedTheme === "light");
            const glyph = document.createElement("span");
            glyph.className = "mc-file-icon mc-code-file-icon"; glyph.setAttribute("aria-hidden", "true"); glyph.style.color = icon.color || "";
            glyph.style.setProperty("--mc-code-file-icon-character", JSON.stringify(icon.character));
            const label = document.createElement("span"); label.className = "label-name"; label.textContent = name;
            const description = document.createElement("span"); description.className = "label-description"; description.textContent = path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "";
            element.title = path; element.classList.toggle("strikethrough", Boolean(options?.strikethrough)); element.append(glyph, label, description);
          },
          dispose: () => element.replaceChildren(),
        }),
      }, instantiation);
      viewModel.isLoading.set(true, undefined); native._viewModel.set(viewModel, undefined);
      resize = new ResizeObserver(() => { if (host.current) native?._dimension.set({ width: host.current.clientWidth, height: host.current.clientHeight }, undefined); });
      resize.observe(host.current);
      native._dimension.set({ width: host.current.clientWidth, height: host.current.clientHeight }, undefined);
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
        models.push(originalModel, modifiedModel);
        return { original: file.status === "A" ? undefined : { uri: originalUri, textModel: file.is_binary ? undefined : originalModel }, modified: file.status === "D" ? undefined : { uri: modifiedUri, textModel: file.is_binary ? undefined : modifiedModel }, originalModel, modifiedModel,
          options: { readOnly: true, originalEditable: false, fontSize: 12, lineHeight: 0, glyphMargin: true, lineNumbersMinChars: 3, lineDecorationsWidth: 10, padding: { top: 0, bottom: 0 }, minimap: { enabled: false }, renderSideBySide: true } } satisfies NativeDiffDocument;
      }));
      if (!current()) return;
      const resolved = new NativeMultiDiffViewModel(documents.filter((document): document is NonNullable<typeof document> => Boolean(document)), instantiation);
      viewModels.push(resolved); native._viewModel.set(resolved, undefined);
    })().catch(reason => { if (current()) setError(reason instanceof Error ? reason.message : String(reason)); });
    return () => {
      controller.abort(); unsubscribe(); resize?.disconnect();
      native?.dispose(); viewModels.forEach(viewModel => viewModel.dispose()); models.forEach(model => model.dispose());
      instantiation?.dispose();
    };
  }, [comparison, locale]);
  useEffect(() => { void import("./monacoRuntime").then(monaco => defineMiniCodeMonacoTheme(monaco, theme)); }, [theme]);
  return <div className="mc-native-git-multidiff" role="region" aria-label={comparison.title}>{error ? <p role="alert">{error}</p> : <div ref={host} className="mc-native-git-multidiff-host" aria-label={t("更改")} />}</div>;
}
