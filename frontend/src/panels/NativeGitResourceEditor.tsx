/* Copyright (c) Microsoft Corporation. Licensed under the MIT License.
 * Installed Mne/Zz/jY placeholder/side-by-side editors (offset 7234846) and
 * RM EditorResolver picker (7073289). Git input ownership uses MiniCode's API.
 */
import { useEffect, useRef } from "react";
import { Button } from "monaco-editor/base/browser/ui/button/button.js";
import { DomScrollableElement } from "monaco-editor/base/browser/ui/scrollbar/scrollableElement.js";
import { SplitView, Sizing } from "monaco-editor/base/browser/ui/splitview/splitview.js";
import { defaultButtonStyles } from "monaco-editor/platform/theme/browser/defaultStyles.js";
import { registerColor } from "monaco-editor/platform/theme/common/colorUtils.js";
import { contrastBorder } from "monaco-editor/platform/theme/common/colors/baseColors.js";
import { Event } from "monaco-editor/base/common/event.js";
import type * as Monaco from "monaco-editor";
import { useAppStore } from "../stores";
import { useI18n } from "../i18n";
import { authHeaders, errorMessageFromResponseText, fetchWithTimeout } from "../protocol/api";
import { nativeCodePick } from "./NativeCodeQuickInput";
import { nativeGitComparisonUrl, type NativeGitResourceInput } from "./native-git-comparison";
import { configureMiniCodeMonacoWorkers } from "./monaco-language-services";
import { defineMiniCodeMonacoTheme, miniCodeMonacoThemeName } from "./monaco-theme";
import { bindNativeWorkbenchHoverDelegateFactory } from "./native-multi-diff-instantiation";
import "./NativeGitResourceEditor.css";

type Disposable = { dispose(): void };
type Pick = { id?: string; label: string; type?: string; description?: string; detail?: string };
// Installed workbench color registry, offset 4008320 and 4008898. The native
// theme's editorGroup.border override remains owned by monacoTheme.
const nativeEditorGroupBorder = registerColor("editorGroup.border", { dark: "#444444", light: "#E7E7E7", hcDark: contrastBorder, hcLight: contrastBorder }, "Color to separate multiple editor groups from each other. Editor groups are the containers of editors.");
registerColor("sideBySideEditor.verticalBorder", nativeEditorGroupBorder, "Color to separate two editors from each other when shown side by side in an editor group from left to right.");
/** Installed gC.addButton/pushButton, offset 2470426. Monaco omits ButtonBar. */
class NativeButtonBar {
  private buttons: Button[] = [];
  private disposables: Disposable[] = [];
  constructor(private container: HTMLElement) {}
  addButton(options: ConstructorParameters<typeof Button>[1]) {
    const button = new Button(this.container, options), index = this.buttons.length; this.buttons.push(button); this.disposables.push(button);
    const keydown = (event: KeyboardEvent) => {
      const next = event.key === "ArrowLeft" ? index > 0 ? index - 1 : this.buttons.length - 1 : event.key === "ArrowRight" ? index === this.buttons.length - 1 ? 0 : index + 1 : undefined;
      if (next !== undefined) { this.buttons[next].element.focus(); event.preventDefault(); event.stopPropagation(); }
    };
    button.element.addEventListener("keydown", keydown); this.disposables.push({ dispose: () => button.element.removeEventListener("keydown", keydown) }); return button;
  }
  dispose() { this.disposables.forEach(disposable => disposable.dispose()); }
}
/** Source RM uses the registered editor list; this owner registers Text Editor. */
async function pickNativeGitTextEditor(input: NativeGitResourceInput, english: boolean, signal: AbortSignal, configure?: "file" | "diff"): Promise<boolean> {
  const name = input.file.path.split("/").at(-1)!, extension = name.includes(".") ? `*.${name.split(".").at(-1)}` : name;
  const picks: Pick[] = [{ id: "default", label: english ? "Text Editor" : "文本编辑器", description: english ? "Default" : "默认", detail: english ? "Built-in" : "内置" }];
  if (!configure && name.includes(".")) {
    picks.push({ type: "separator", label: "" }, { id: "configureDefault", label: english ? `Configure default editor for '${extension}'...` : `配置“${extension}”的默认编辑器...` });
    if (input.kind === "diff") picks.push({ id: "configureDefaultDiff", label: english ? `Configure default editor (diff only) for '${extension}'...` : `配置“${extension}”的默认编辑器（仅差异）...` });
  }
  const placeholder = configure ? english ? `Select new default editor${configure === "diff" ? " (diff only)" : ""} for '${extension}'` : `选择“${extension}”的新默认编辑器${configure === "diff" ? "（仅差异）" : ""}`
    : english ? `Select editor for '${name}'` : `选择“${name}”的编辑器`;
  const selected = await nativeCodePick(picks, placeholder, signal);
  if (!selected || signal.aborted) return false;
  if (selected.id === "configureDefault") return pickNativeGitTextEditor(input, english, signal, "file");
  if (selected.id === "configureDefaultDiff") return pickNativeGitTextEditor(input, english, signal, "diff");
  // Source EditorResolver.setDefaultEditor returns without writing an association
  // when the selected editor is already the sole natural default.
  return selected.id === "default";
}

export function NativeGitResourceEditor({ input }: { input: NativeGitResourceInput }) {
  const host = useRef<HTMLDivElement>(null); const { locale } = useI18n();
  const theme = useAppStore(state => state.resolvedTheme);
  useEffect(() => {
    const controller = new AbortController(), english = locale === "en-US", owner = input.comparison;
    const disposables: Disposable[] = [], models: Monaco.editor.ITextModel[] = [];
    let resize: ResizeObserver | undefined, split: SplitView | undefined, native: Monaco.editor.IStandaloneDiffEditor | Monaco.editor.IStandaloneCodeEditor | undefined;
    const current = () => !controller.signal.aborted && useAppStore.getState().appMode === "code" && useAppStore.getState().workingDirectory === owner.workspaceRoot && useAppStore.getState().conversationId === owner.conversationId;
    const unsubscribe = useAppStore.subscribe(() => { if (!current()) controller.abort(); });
    const sides: Array<"old" | "new"> = input.kind === "diff" ? ["old", "new"] : [input.side ?? "new"];
    const bytes = new Map<"old" | "new", Uint8Array>();
    const read = async (side: "old" | "new") => {
      if (bytes.has(side)) return bytes.get(side)!;
      const url = nativeGitComparisonUrl(owner, "file", input.file.path, side); url.searchParams.set("format", "raw");
      const response = await fetchWithTimeout(url, { headers: authHeaders(), signal: controller.signal });
      if (!response.ok) throw new Error(errorMessageFromResponseText(await response.text(), response.statusText));
      const value = new Uint8Array(await response.arrayBuffer());
      if (current()) bytes.set(side, value); return value;
    };
    const layout = () => {
      const element = host.current; if (!element) return;
      split?.layout(element.clientWidth, element.clientHeight); native?.layout({ width: element.clientWidth, height: element.clientHeight });
    };
    const placeholder = (parent: HTMLElement, side: "old" | "new", label: string, icon: "warning" | "error", actionLabel: string, action: () => void) => {
      const element = document.createElement("div"); element.className = "monaco-editor-pane-placeholder"; element.tabIndex = 0; element.style.outline = "none";
      element.setAttribute("aria-label", `${input.file.path.split("/").at(-1)}, ${label}`); element.dataset.gitSide = side;
      const scroll = new DomScrollableElement(element, { horizontal: 1, vertical: 1 }); disposables.push(scroll); parent.append(scroll.getDomNode());
      const iconContainer = document.createElement("div"); iconContainer.className = "editor-placeholder-icon-container";
      const glyph = document.createElement("span"); glyph.className = `codicon codicon-${icon}`; iconContainer.append(glyph);
      const labelContainer = document.createElement("div"); labelContainer.className = "editor-placeholder-label-container";
      const text = document.createElement("span"); text.textContent = label.slice(0, 1024); labelContainer.append(text);
      const actions = document.createElement("div"); actions.className = "editor-placeholder-buttons-container";
      element.append(iconContainer, labelContainer, actions);
      const buttons = new NativeButtonBar(actions); disposables.push(buttons); const button = buttons.addButton({ ...defaultButtonStyles, secondary: false }); button.label = actionLabel;
      disposables.push(button.onDidClick(event => { event?.preventDefault(); event?.stopPropagation(); action(); }));
      return { element, layout(width: number, height: number) { element.style.width = `${width}px`; element.style.height = `${height}px`; element.classList.toggle("max-height-200px", height <= 200); scroll.scanDomNode(); } };
    };
    const clear = () => { resize?.disconnect(); bindNativeWorkbenchHoverDelegateFactory(); native?.dispose(); native = undefined; models.splice(0).forEach(model => model.dispose()); split?.dispose(); split = undefined; disposables.splice(0).forEach(disposable => disposable.dispose()); host.current?.replaceChildren(); };
    const showText = async () => {
      const data = await Promise.all(sides.map(read)); const monaco = await import("./monaco-runtime");
      if (!current() || !host.current) return;
      clear(); defineMiniCodeMonacoTheme(monaco, useAppStore.getState().resolvedTheme);
      const resolved = data.map((value, index) => {
        const side = sides[index], path = side === "old" ? input.file.old_path || input.file.path : input.file.path;
        // Explicit EditorResolver Text Editor selection permits the source UTF-8
        // decoder. Bytes stay raw for binary panes until that selection occurs.
        const model = monaco.editor.createModel(new TextDecoder("utf-8").decode(value), "plaintext", monaco.Uri.from({ scheme: "git", path: `/${path}`, query: `${JSON.stringify([owner.source, owner.baseRef, owner.commitHash, side])}-${crypto.randomUUID()}` }));
        models.push(model); return model;
      });
      const options = { readOnly: true, theme: miniCodeMonacoThemeName(useAppStore.getState().resolvedTheme), fontSize: 12, lineHeight: 0, minimap: { enabled: false } };
      if (input.kind === "diff") { const editor = monaco.editor.createDiffEditor(host.current, { ...options, originalEditable: false }); editor.setModel({ original: resolved[0], modified: resolved[1] }); native = editor; }
      else { const editor = monaco.editor.create(host.current, options); editor.setModel(resolved[0]); native = editor; }
      bindNativeWorkbenchHoverDelegateFactory();
      resize = new ResizeObserver(layout); resize.observe(host.current); layout(); native.focus();
    };
    const showError = (error: unknown) => {
      if (!current() || !host.current) return;
      clear(); const pane = placeholder(host.current, sides.at(-1)!, error instanceof Error ? error.message : String(error), "error", english ? "Try Again" : "重试", () => void start());
      const relayout = () => { if (host.current) pane.layout(host.current.clientWidth, host.current.clientHeight); };
      resize = new ResizeObserver(relayout); resize.observe(host.current); relayout();
    };
    const openAnyway = async () => {
      try { if (await pickNativeGitTextEditor(input, english, controller.signal)) await showText(); }
      catch (error) { showError(error); }
    };
    const start = async () => {
      try {
        const monaco = await import("./monaco-runtime"); if (!current() || !host.current) return;
        defineMiniCodeMonacoTheme(monaco, useAppStore.getState().resolvedTheme);
        if (!input.file.is_binary) { await showText(); return; }
        clear(); const label = english ? "The file is not displayed in the text editor because it is either binary or uses an unsupported text encoding." : "此文件未在文本编辑器中显示，因为它是二进制文件或使用了不受支持的文本编码。";
        const panes = sides.map(side => { const container = document.createElement("div"); container.className = `side-by-side-editor-container editor-instance ${side === "old" ? "secondary" : "primary"}`; return { container, pane: placeholder(container, side, label, "warning", english ? "Open Anyway" : "仍然打开", () => void openAnyway()) }; });
        if (panes.length === 2) {
          split = new SplitView(host.current, { orientation: 1 });
          for (const { container, pane } of panes) split.addView({ element: container, minimumSize: 220, maximumSize: Infinity, onDidChange: Event.None, layout: width => pane.layout(width, host.current?.clientHeight ?? 0) }, Sizing.Distribute);
          panes[1].container.style.borderLeft = "1px solid var(--vscode-sideBySideEditor-verticalBorder)";
          resize = new ResizeObserver(layout); resize.observe(host.current); layout(); split.distributeViewSizes();
          disposables.push(split.onDidSashReset(() => split?.distributeViewSizes())); panes.at(-1)!.pane.element.focus();
        } else {
          host.current.append(panes[0].container); const relayout = () => { if (host.current) panes[0].pane.layout(host.current.clientWidth, host.current.clientHeight); };
          resize = new ResizeObserver(relayout); resize.observe(host.current); relayout(); panes[0].pane.element.focus();
        }
        // BinaryEditor resolves metadata without decoding bytes as text.
        await Promise.all(sides.map(read));
      } catch (error) { showError(error); }
    };
    configureMiniCodeMonacoWorkers(); void start();
    return () => { controller.abort(); unsubscribe(); clear(); native?.dispose(); models.forEach(model => model.dispose()); };
  }, [input, locale]);
  useEffect(() => {
    let disposed = false;
    void import("./monaco-runtime").then(async monaco => { await defineMiniCodeMonacoTheme(monaco, theme); if (!disposed) monaco.editor.setTheme(miniCodeMonacoThemeName(theme)); });
    return () => { disposed = true; };
  }, [theme]);
  return <div ref={host} className="monaco-component mc-native-git-resource-editor side-by-side-editor horizontal" role="region" aria-label={input.title} />;
}
