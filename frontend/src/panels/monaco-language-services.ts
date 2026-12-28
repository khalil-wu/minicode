import type * as Monaco from "monaco-editor/editor/editor.api.js";
import EditorWorker from "monaco-editor/editor/editor.worker?worker";
import TypeScriptWorker from "./workspace-typescript-worker?worker";
import CssWorker from "monaco-editor/languages/features/css/css.worker?worker";
import HtmlWorker from "./workspace-html-worker?worker";
import JsonWorker from "monaco-editor/languages/features/json/json.worker?worker";
import { normalizeWorkspacePath } from "../lib/workspace-path";
import type { IExtraLibs } from "monaco-editor/languages/features/typescript/register.js";
import { WORKSPACE_TYPESCRIPT_METADATA_URI, type WorkspaceTypeScriptMetadata } from "./workspace-typescript-contract";
import { loadMiniCodeEditorFeatures } from "./monaco-editor-features";
import { registerEditorLanguageServices } from "./editor-language-client";
import { registerEditorSnippets } from "./editor-snippets";
import { registerInlinePrediction } from "./editor-inline-completion";
import { installStandaloneBulkEditSnippetSupport } from "./workspace-bulk-edit-undo";
import { registerWorkspaceTypeScriptCodeActions } from "./workspace-typescript-code-actions";

export function configureMiniCodeMonacoWorkers(): void {
  globalThis.MonacoEnvironment = {
    ...globalThis.MonacoEnvironment,
    getWorker: (_workerId, label) => {
      switch (label) {
        case "typescript":
        case "javascript": return new TypeScriptWorker();
        case "css":
        case "scss":
        case "less": return new CssWorker();
        case "html":
        case "handlebars":
        case "razor": return new HtmlWorker();
        case "json": return new JsonWorker();
        default: return new EditorWorker();
      }
    },
  };
}

let languageServicesPromise: Promise<void> | undefined;
let editorExtensionsRegistered = false;
const fallbackActivated = new Set<string>();
let typescriptServices: typeof import("monaco-editor/languages/features/typescript/register.js");
let htmlServices: typeof import("monaco-editor/languages/features/html/register.js") | undefined;
let pendingHtmlWorkspaceRootUri: string | undefined;

function applyHtmlWorkspaceRootUri(rootUri: string | undefined): void {
  pendingHtmlWorkspaceRootUri = rootUri;
  if (!htmlServices || !rootUri) return;
  for (const defaults of [htmlServices.htmlDefaults, htmlServices.handlebarDefaults, htmlServices.razorDefaults]) {
    defaults.setOptions({
      ...defaults.options,
      workspaceRootUri: rootUri,
    } as typeof defaults.options);
  }
}

export function loadMiniCodeLanguageServices(): Promise<void> {
  if (languageServicesPromise) return languageServicesPromise;
  const pending = (async () => {
    const monaco = await import("./monaco-runtime");
    const [{ StandaloneServices }, { ILanguageService }] = await Promise.all([
      import("monaco-editor/editor/standalone/browser/standaloneServices.js"),
      import("monaco-editor/editor/common/languages/language.js"),
    ]);
    const languages = StandaloneServices.get<{
      requestRichLanguageFeatures: (languageId: string) => void;
      _requestedRichLanguages?: Set<string>;
    }>(ILanguageService);
    const preRequested = new Set<string>(languages._requestedRichLanguages ?? []);
    for (const model of monaco.editor.getModels()) preRequested.add(model.getLanguageId());

    const [typescript, css, html, json] = await Promise.all([
      import("monaco-editor/languages/features/typescript/register.js"),
      import("monaco-editor/languages/features/css/register.js"),
      import("monaco-editor/languages/features/html/register.js"),
      import("monaco-editor/languages/features/json/register.js"),
      loadMiniCodeEditorFeatures(),
      import("monaco-editor/languages/definitions/cpp/register.js"),
    ]);
    typescriptServices = typescript;
    htmlServices = html;
    applyHtmlWorkspaceRootUri(pendingHtmlWorkspaceRootUri);
    const compilerOptions = {
      target: typescript.ScriptTarget.ESNext,
      module: typescript.ModuleKind.ESNext,
      moduleResolution: typescript.ModuleResolutionKind.NodeJs,
      jsx: typescript.JsxEmit.Preserve,
      allowJs: true,
      allowSyntheticDefaultImports: true,
    };
    for (const defaults of [typescript.typescriptDefaults, typescript.javascriptDefaults]) {
      // The native adapter drops cross-file code-fix targets. Replace only
      // that provider before either native TS/JS mode is activated.
      defaults.setModeConfiguration({ ...defaults.modeConfiguration, codeActions: false });
      defaults.setCompilerOptions({ ...defaults.getCompilerOptions(), ...compilerOptions });
      defaults.setEagerModelSync(true);
      defaults.setDiagnosticsOptions({ ...defaults.getDiagnosticsOptions(), onlyVisible: true });
    }
    // The project index needs both services even when the first file is HTML
    // or the workspace contains only JS. Use Monaco's once-per-language
    // activation so later models do not register a second set of providers.
    // Load the mode's production chunks before firing Monaco's async listeners;
    // Vite's first preload otherwise races a concurrent worker getter.
    const tsMode = await import("monaco-editor/languages/features/typescript/tsMode.js");
    languages.requestRichLanguageFeatures("typescript");
    languages.requestRichLanguageFeatures("javascript");
    const ensureTypeScriptWorker = async (
      languageId: "typescript" | "javascript",
      getWorker: () => Promise<unknown>,
      setup: (defaults: unknown) => void,
      defaults: unknown,
    ) => {
      try {
        await getWorker();
      } catch (error) {
        if (!fallbackActivated.has(languageId)) {
          fallbackActivated.add(languageId);
          setup(defaults);
          await getWorker();
          return;
        }
        throw error;
      }
    };
    await Promise.all([
      ensureTypeScriptLanguageReady(ensureTypeScriptWorker, typescript, tsMode),
      activatePreRequestedBuiltins(preRequested, css, html, json),
    ]);
    if (!editorExtensionsRegistered) {
      editorExtensionsRegistered = true;
      installStandaloneBulkEditSnippetSupport();
      registerWorkspaceTypeScriptCodeActions(monaco, typescript);
      registerEditorLanguageServices(monaco);
      registerEditorSnippets(monaco);
      registerInlinePrediction(monaco);
    }
  })().catch((error) => {
    if (languageServicesPromise === pending) languageServicesPromise = undefined;
    throw error;
  });
  languageServicesPromise = pending;
  return pending;
}

async function ensureTypeScriptLanguageReady(
  ensure: (
    languageId: "typescript" | "javascript",
    getWorker: () => Promise<unknown>,
    setup: (defaults: unknown) => void,
    defaults: unknown,
  ) => Promise<void>,
  typescript: typeof import("monaco-editor/languages/features/typescript/register.js"),
  tsMode: typeof import("monaco-editor/languages/features/typescript/tsMode.js"),
): Promise<void> {
  await Promise.all([
    ensure("typescript", () => typescript.getTypeScriptWorker(), tsMode.setupTypeScript, typescript.typescriptDefaults),
    ensure("javascript", () => typescript.getJavaScriptWorker(), tsMode.setupJavaScript, typescript.javascriptDefaults),
  ]);
}

async function activatePreRequestedBuiltins(
  preRequested: Set<string>,
  css: typeof import("monaco-editor/languages/features/css/register.js"),
  html: typeof import("monaco-editor/languages/features/html/register.js"),
  json: typeof import("monaco-editor/languages/features/json/register.js"),
): Promise<void> {
  const tasks: Promise<void>[] = [];
  if (preRequested.has("json") && !fallbackActivated.has("json")) {
    tasks.push(
      json.getWorker().then(() => undefined, async () => {
        if (fallbackActivated.has("json")) return;
        fallbackActivated.add("json");
        const mode = await import("monaco-editor/languages/features/json/jsonMode.js");
        mode.setupMode(json.jsonDefaults);
      }),
    );
  }
  const cssEntries = [
    ["css", css.cssDefaults],
    ["scss", css.scssDefaults],
    ["less", css.lessDefaults],
  ] as const;
  const cssToActivate = cssEntries.filter(([id]) => preRequested.has(id) && !fallbackActivated.has(id));
  if (cssToActivate.length > 0) {
    tasks.push((async () => {
      const mode = await import("monaco-editor/languages/features/css/cssMode.js");
      for (const [id, defaults] of cssToActivate) {
        if (fallbackActivated.has(id)) continue;
        fallbackActivated.add(id);
        mode.setupMode(defaults);
      }
    })());
  }
  const htmlEntries = [
    ["html", html.htmlDefaults],
    ["handlebars", html.handlebarDefaults],
    ["razor", html.razorDefaults],
  ] as const;
  const htmlToActivate = htmlEntries.filter(([id]) => preRequested.has(id) && !fallbackActivated.has(id));
  if (htmlToActivate.length > 0) {
    tasks.push((async () => {
      const mode = await import("monaco-editor/languages/features/html/htmlMode.js");
      for (const [id, defaults] of htmlToActivate) {
        if (fallbackActivated.has(id)) continue;
        fallbackActivated.add(id);
        mode.setupMode(defaults);
      }
    })());
  }
  if (tasks.length > 0) await Promise.all(tasks);
}

export function setWorkspaceTypeScriptFiles(metadata: WorkspaceTypeScriptMetadata, files: Array<{ filePath: string; content: string }>): void {
  const extraLibs = [...files, { filePath: WORKSPACE_TYPESCRIPT_METADATA_URI, content: JSON.stringify(metadata) }];
  for (const defaults of [typescriptServices.typescriptDefaults, typescriptServices.javascriptDefaults]) defaults.setExtraLibs(extraLibs);
  if (metadata.workspaceRoot) {
    const rootUri = editorModelUri("", metadata.workspaceRoot);
    applyHtmlWorkspaceRootUri(rootUri.endsWith("/") ? rootUri : `${rootUri}/`);
  }
}

export async function getWorkspaceTypeScriptWorker(resource: Monaco.Uri) {
  const factory = /\.[cm]?tsx?$/i.test(resource.path)
    ? await typescriptServices.getTypeScriptWorker()
    : await typescriptServices.getJavaScriptWorker();
  return factory(resource);
}

export async function syncWorkspaceTypeScriptModels(resources: Monaco.Uri[]): Promise<{
  configurationRequests: () => Promise<string[]>;
  dependencyRequests: () => Promise<string[]>;
  configurationDiagnostics: () => Promise<Array<{ path: string; message: string }>>;
  addConfigurationFiles: (files: Array<{ filePath: string; content: string }>) => Promise<void>;
}> {
  const [typescriptFactory, javascriptFactory] = await Promise.all([typescriptServices.getTypeScriptWorker(), typescriptServices.getJavaScriptWorker()]);
  const [typescriptWorker, javascriptWorker] = await Promise.all([typescriptFactory(...resources), javascriptFactory(...resources)]);
  const workers = [typescriptWorker, javascriptWorker] as unknown as Array<{
    getConfigurationFileRequests: () => Promise<string[]>;
    getDependencyFileRequests: () => Promise<string[]>;
    getConfigurationDiagnostics: () => Promise<Array<{ path: string; message: string }>>;
    updateExtraLibs: (extraLibs: IExtraLibs) => Promise<void>;
  }>;
  // setExtraLibs schedules Monaco's automatic update for a later macrotask.
  // Await this snapshot before asking already-running workers about it.
  await Promise.all(workers.map((worker, index) => worker.updateExtraLibs(index === 0
    ? typescriptServices.typescriptDefaults.getExtraLibs() : typescriptServices.javascriptDefaults.getExtraLibs())));
  return {
    configurationRequests: async () => [...new Set((await Promise.all(workers.map((worker) => worker.getConfigurationFileRequests()))).flat())],
    dependencyRequests: async () => [...new Set((await Promise.all(workers.map((worker) => worker.getDependencyFileRequests()))).flat())],
    configurationDiagnostics: async () => [...new Map((await Promise.all(workers.map((worker) => worker.getConfigurationDiagnostics()))).flat().map((issue) => [`${issue.path}:${issue.message}`, issue])).values()],
    addConfigurationFiles: async (files) => {
      const extras = Object.entries(typescriptServices.typescriptDefaults.getExtraLibs()).map(([filePath, entry]) => ({ filePath, content: entry.content }));
      const merged = new Map(extras.map((file) => [file.filePath, file]));
      for (const file of files) merged.set(file.filePath, file);
      for (const defaults of [typescriptServices.typescriptDefaults, typescriptServices.javascriptDefaults]) defaults.setExtraLibs([...merged.values()]);
      await Promise.all(workers.map((worker, index) => worker.updateExtraLibs(index === 0 ? typescriptServices.typescriptDefaults.getExtraLibs() : typescriptServices.javascriptDefaults.getExtraLibs())));
    },
  };
}

/** Real file paths let Monaco resolve relative imports between open models. */
export function editorModelUri(path: string, workspaceRoot: string): string {
  const normalizedPath = normalizeWorkspacePath(path);
  const absolutePath = normalizedPath.startsWith("/") || /^[A-Za-z]:\//.test(normalizedPath)
    ? normalizedPath
    : normalizeWorkspacePath(`${workspaceRoot}/${normalizedPath}`);
  if (absolutePath.startsWith("//")) {
    const [host, ...parts] = absolutePath.slice(2).split("/");
    return `file://${host}/${parts.map(encodeURIComponent).join("/")}`;
  }
  return `file:///${absolutePath.replace(/^\//, "").split("/").map(encodeURIComponent).join("/")}`;
}

type OpenEditorFile = (
  path: string,
  label?: string,
  target?: { line?: number; column?: number; exact?: boolean },
) => void;

export function registerMiniCodeEditorOpener(monaco: typeof Monaco, openFile: OpenEditorFile): Monaco.IDisposable {
  return monaco.editor.registerEditorOpener({
    openCodeEditor: (_source, resource, selectionOrPosition) => {
      if (resource.scheme !== "file") return false;
      const position = selectionOrPosition && ("startLineNumber" in selectionOrPosition
        ? { line: selectionOrPosition.startLineNumber, column: selectionOrPosition.startColumn }
        : { line: selectionOrPosition.lineNumber, column: selectionOrPosition.column });
      const path = normalizeWorkspacePath(resource.fsPath);
      openFile(path, path.split("/").pop(), { ...position, exact: true });
      return true;
    },
  });
}
