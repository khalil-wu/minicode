import { URI } from "monaco-editor/base/common/uri.js";
import { TypeScriptWorker as NativeTypeScriptWorker } from "monaco-editor/languages/features/typescript/tsWorker.js";
import { typescript as ts } from "monaco-editor/languages/features/typescript/lib/typescriptServices.js";
import type { IExtraLibs, TypeScriptWorker as TypeScriptWorkerRpc } from "monaco-editor/languages/features/typescript/register.js";
import type * as TS from "typescript";
import { WORKSPACE_TYPESCRIPT_METADATA_URI, type WorkspaceTypeScriptMetadata } from "./workspace-typescript-contract";
export { WORKSPACE_TYPESCRIPT_METADATA_URI, type WorkspaceTypeScriptMetadata } from "./workspace-typescript-contract";

export interface WorkspaceMirrorModel {
  uri: { toString(skipEncoding?: boolean): string };
  version: number;
  getValue(): string;
}

export interface WorkspaceTypeScriptContext { getMirrorModels(): WorkspaceMirrorModel[]; }
export interface WorkspaceTypeScriptCreateData {
  compilerOptions: TS.CompilerOptions;
  extraLibs: IExtraLibs;
  inlayHintsOptions?: object;
}

const canonicalUri = (fileName: string): string => {
  if (!fileName) return "";
  if (!fileName.startsWith("file:")) return fileName;
  try {
    return URI.parse(fileName).toString();
  } catch {
    return fileName;
  }
};
const parentUri = (fileName: string): string => {
  if (!fileName) return "file:///";
  try {
    const uri = URI.parse(fileName);
    return uri.with({ path: uri.path.slice(0, uri.path.lastIndexOf("/")) || "/" }).toString();
  } catch {
    return "file:///";
  }
};
const fileBasename = (fileName: string): string => {
  if (!fileName) return "";
  try {
    return URI.parse(fileName).path.split("/").pop() ?? "";
  } catch {
    return fileName.split("/").pop() ?? "";
  }
};
const isDependency = (fileName: string): boolean => {
  if (!fileName) return false;
  try {
    return URI.parse(fileName).path.toLowerCase().split("/").includes("node_modules");
  } catch {
    return fileName.toLowerCase().split(/[/\\]/).includes("node_modules");
  }
};
const configName = (fileName: string): boolean => /^(?:tsconfig(?:\.[^.]+)*|jsconfig)\.json$/i.test(fileBasename(fileName));

function parseWorkspaceMetadata(extraLibs: IExtraLibs | undefined): WorkspaceTypeScriptMetadata {
  const raw = extraLibs?.[WORKSPACE_TYPESCRIPT_METADATA_URI]?.content;
  if (typeof raw === "string" && raw.trim()) {
    try {
      const parsed = JSON.parse(raw) as Partial<WorkspaceTypeScriptMetadata>;
      if (parsed && typeof parsed === "object") {
        return {
          workspaceRoot: typeof parsed.workspaceRoot === "string" ? parsed.workspaceRoot : "",
          caseSensitive: typeof parsed.caseSensitive === "boolean" ? parsed.caseSensitive : true,
          sourceFileNames: Array.isArray(parsed.sourceFileNames) ? parsed.sourceFileNames : [],
          readOnlyFileNames: Array.isArray(parsed.readOnlyFileNames) ? parsed.readOnlyFileNames : [],
          dependencyFileNames: Array.isArray(parsed.dependencyFileNames) ? parsed.dependencyFileNames : [],
        };
      }
    } catch {
      // Fall back to empty standalone metadata when extraLibs has no valid workspace metadata.
    }
  }
  return {
    workspaceRoot: "",
    caseSensitive: true,
    sourceFileNames: [],
    readOnlyFileNames: [],
    dependencyFileNames: [],
  };
}

interface WorkspaceProject {
  configFileName?: string;
  configSource?: TS.TsConfigSourceFile;
  directory: string;
  parsed: TS.ParsedCommandLine;
  dynamicFileNames?: Set<string>;
  worker?: WorkspaceProjectWorker;
}

class WorkspaceSnapshot {
  metadata: WorkspaceTypeScriptMetadata;
  mirrors = new Map<string, WorkspaceMirrorModel>();
  private files = new Map<string, { fileName: string; entry: IExtraLibs[string] }>();
  private baseDirectories = new Map<string, { files: Set<string>; directories: Set<string> }>();
  private mirrorDirectories = new Map<string, { files: Set<string>; directories: Set<string> }>();
  private configurationRequests = new Set<string>();
  private dependencyRequests = new Set<string>();
  private dependencyFiles = new Set<string>();

  constructor(readonly context: WorkspaceTypeScriptContext, readonly extraLibs: IExtraLibs) {
    this.metadata = parseWorkspaceMetadata(extraLibs);
    for (const [fileName, entry] of Object.entries(extraLibs ?? {})) {
      if (!fileName.startsWith("file:")) continue;
      const normalized = canonicalUri(fileName);
      this.files.set(this.key(normalized), { fileName: normalized, entry });
      this.addDirectoryEntry(this.baseDirectories, normalized);
    }
    for (const fileName of this.metadata.dependencyFileNames ?? []) {
      const normalized = canonicalUri(fileName);
      this.dependencyFiles.add(this.key(normalized));
      this.addDirectoryEntry(this.baseDirectories, normalized);
    }
    // Monaco creates this service before its worker server exists. Mirror
    // models become available when the first RPC query reaches projectFor.
  }

  key(fileName: string): string {
    const uri = canonicalUri(fileName);
    return this.metadata.caseSensitive ? uri : uri.toLowerCase();
  }

  refreshMirrors(): void {
    this.mirrors.clear();
    this.mirrorDirectories.clear();
    for (const model of this.context.getMirrorModels()) {
      const fileName = canonicalUri(model.uri.toString());
      this.mirrors.set(this.key(fileName), model);
      this.addDirectoryEntry(this.mirrorDirectories, fileName);
    }
  }

  readFile = (fileName: string): string | undefined => {
    const key = this.key(fileName);
    const content = this.mirrors.get(key)?.getValue() ?? this.files.get(key)?.entry.content;
    if (content === undefined && this.dependencyFiles.has(key)) this.dependencyRequests.add(canonicalUri(fileName));
    return content;
  };
  fileExists = (fileName: string): boolean => this.dependencyFiles.has(this.key(fileName)) || this.readFile(fileName) !== undefined;
  readConfigurationFile = (fileName: string): string | undefined => {
    const content = this.readFile(fileName);
    if (content === undefined && fileName.startsWith("file:") && /\.json$/i.test(URI.parse(fileName).path)) {
      this.configurationRequests.add(canonicalUri(fileName));
    }
    return content;
  };
  configurationFileExists = (fileName: string): boolean => this.readConfigurationFile(fileName) !== undefined;
  requestedConfigurationFiles(): string[] { return Array.from(this.configurationRequests); }
  requestedDependencyFiles(): string[] { return Array.from(this.dependencyRequests); }
  directoryExists = (directory: string): boolean => {
    const key = this.directoryKey(directory);
    return this.baseDirectories.has(key) || this.mirrorDirectories.has(key);
  };
  getDirectories = (directory: string): string[] => {
    const key = this.directoryKey(directory);
    const merged = new Set<string>([
      ...(this.baseDirectories.get(key)?.directories ?? []),
      ...(this.mirrorDirectories.get(key)?.directories ?? []),
    ]);
    return Array.from(merged);
  };
  version(fileName: string): string | undefined {
    const key = this.key(fileName);
    const model = this.mirrors.get(key);
    const file = this.files.get(key);
    return model ? String(model.version) : file ? String(file.entry.version) : undefined;
  }
  fileNames(): string[] { return Array.from(this.files.values(), (file) => file.fileName); }
  sourceNames(): string[] { return this.metadata.sourceFileNames.map(canonicalUri); }
  readDirectory = (root: string, extensions?: readonly string[], excludes?: readonly string[], includes?: readonly string[], depth?: number): string[] => {
    return ts.matchFiles(root, extensions, excludes, includes, this.metadata.caseSensitive, this.metadata.workspaceRoot, depth,
      (directory) => {
        const key = this.directoryKey(directory);
        const base = this.baseDirectories.get(key);
        const mirror = this.mirrorDirectories.get(key);
        const files = new Set<string>([...(base?.files ?? []), ...(mirror?.files ?? [])]);
        const directories = new Set<string>([...(base?.directories ?? []), ...(mirror?.directories ?? [])]);
        return { files: Array.from(files), directories: Array.from(directories) };
      }, canonicalUri);
  };

  private directoryKey(directory: string): string { return this.key(directory).replace(/\/$/, ""); }
  private directory(map: Map<string, { files: Set<string>; directories: Set<string> }>, directory: string) {
    const key = this.directoryKey(directory);
    let entry = map.get(key);
    if (!entry) {
      entry = { files: new Set<string>(), directories: new Set<string>() };
      map.set(key, entry);
    }
    return entry;
  }
  private addDirectoryEntry(map: Map<string, { files: Set<string>; directories: Set<string> }>, fileName: string): void {
    if (!fileName) return;
    let directory = parentUri(fileName);
    this.directory(map, directory).files.add(fileBasename(fileName));
    let guard = 0;
    while (guard < 128) {
      guard += 1;
      const parsedPath = URI.parse(directory).path;
      if (parsedPath === "/" || parsedPath === "") break;
      const parent = parentUri(directory);
      if (parent === directory) break;
      this.directory(map, parent).directories.add(fileBasename(directory));
      directory = parent;
    }
  }
}

class WorkspaceProjectWorker extends NativeTypeScriptWorker {
  constructor(readonly snapshot: WorkspaceSnapshot, readonly project: WorkspaceProject,
    readonly service: WorkspaceTypeScriptService, createData: WorkspaceTypeScriptCreateData) {
    super(snapshot.context, { ...createData, compilerOptions: project.parsed.options, extraLibs: snapshot.extraLibs });
    this._languageService.dispose();
    this._languageService = ts.createLanguageService(this);
  }
  getScriptFileNames = (): string[] => this.project.dynamicFileNames?.size
    ? [...this.project.parsed.fileNames, ...this.project.dynamicFileNames]
    : this.project.parsed.fileNames;
  getScriptKind(fileName: string): TS.ScriptKind { return ts.getScriptKindFromFileName(fileName); }
  getCurrentDirectory = (): string => this.project.directory;
  useCaseSensitiveFileNames = (): boolean => this.snapshot.metadata.caseSensitive;
  getProjectReferences = (): readonly TS.ProjectReference[] | undefined => this.project.parsed.projectReferences;
  getParsedCommandLine = (configFileName: string): TS.ParsedCommandLine | undefined => this.service.parsedConfig(configFileName);
  useSourceOfProjectReferenceRedirect(): boolean { return true; }
  directoryExists = (directory: string): boolean => this.snapshot.directoryExists(directory);
  getDirectories = (directory: string): string[] => this.snapshot.getDirectories(directory);
  readDirectory = (root: string, extensions?: readonly string[], excludes?: readonly string[], includes?: readonly string[], depth?: number): string[] => this.snapshot.readDirectory(root, extensions, excludes, includes, depth);
  _getModel = (fileName: string): WorkspaceMirrorModel | null => this.snapshot.mirrors.get(this.snapshot.key(fileName)) ?? null;
  _getScriptText = (fileName: string): string | undefined => this.snapshot.readFile(fileName) ?? super._getScriptText(fileName);
  getScriptVersion = (fileName: string): string => this.snapshot.version(fileName) ?? super.getScriptVersion(fileName);
  readFile = (fileName: string): string | undefined => this._getScriptText(fileName);
  fileExists = (fileName: string): boolean => this.snapshot.fileExists(fileName) || this._getScriptText(fileName) !== undefined;
  getCompilerOptionsDiagnostics(fileName: string) {
    return super.getCompilerOptionsDiagnostics(fileName).then((diagnostics) => [
      ...diagnostics,
      ...NativeTypeScriptWorker.clearFiles(this.project.parsed.errors),
    ]);
  }
}

export class WorkspaceTypeScriptService implements TypeScriptWorkerRpc {
  private snapshot: WorkspaceSnapshot;
  private projects = new Map<string, WorkspaceProject>();
  private viewProjects = new Map<string, WorkspaceProject>();
  private defaultProject: WorkspaceProject;

  constructor(private readonly context: WorkspaceTypeScriptContext, private createData: WorkspaceTypeScriptCreateData) {
    this.snapshot = new WorkspaceSnapshot(context, createData.extraLibs);
    this.defaultProject = this.createDefaultProject();
    this.buildProjects();
  }

  private createDefaultProject(): WorkspaceProject {
    return { directory: this.snapshot.metadata.workspaceRoot, parsed: { options: this.createData.compilerOptions, fileNames: this.snapshot.sourceNames(), errors: [] } };
  }

  private parseConfig(configFileName: string): WorkspaceProject {
    const normalized = canonicalUri(configFileName);
    const key = this.snapshot.key(normalized);
    const existing = this.projects.get(key);
    if (existing) return existing;
    const directory = parentUri(normalized);
    const config = ts.readJsonConfigFile(normalized, this.snapshot.readConfigurationFile);
    const parsed = ts.parseJsonSourceFileConfigFileContent(config, {
      useCaseSensitiveFileNames: this.snapshot.metadata.caseSensitive,
      readDirectory: this.snapshot.readDirectory, fileExists: this.snapshot.configurationFileExists, readFile: this.snapshot.readConfigurationFile,
    }, directory, undefined, normalized);
    Object.assign(parsed.options, { ...this.createData.compilerOptions, ...parsed.options });
    const sourceKeys = new Set(this.snapshot.sourceNames().map((fileName) => this.snapshot.key(fileName)));
    for (const mirrorKey of this.snapshot.mirrors.keys()) sourceKeys.add(mirrorKey);
    parsed.fileNames = parsed.fileNames.map(canonicalUri).filter((fileName) => sourceKeys.has(this.snapshot.key(fileName)));
    const project: WorkspaceProject = { configFileName: normalized, configSource: config, directory, parsed };
    this.projects.set(key, project);
    return project;
  }

  private buildProjects(): void {
    for (const fileName of this.snapshot.fileNames()) {
      if (configName(fileName) && !isDependency(fileName)) this.parseConfig(fileName);
    }
    for (const project of this.projects.values()) {
      for (const reference of project.parsed.projectReferences ?? []) this.parsedConfig(ts.resolveProjectReferencePath(reference));
    }
  }

  parsedConfig(configFileName: string): TS.ParsedCommandLine | undefined {
    const resolved = configFileName.endsWith(".json") ? configFileName : `${configFileName.replace(/\/$/, "")}/tsconfig.json`;
    return this.snapshot.configurationFileExists(resolved) ? this.parseConfig(resolved).parsed : undefined;
  }

  private isFileWithinDirectory(fileName: string, directory: string): boolean {
    const normalizedFile = this.snapshot.key(fileName);
    const normalizedDir = this.snapshot.key(directory).replace(/\/$/, "");
    if (!normalizedDir) return false;
    return normalizedFile === normalizedDir || normalizedFile.startsWith(`${normalizedDir}/`);
  }

  private matchesProjectConfig(project: WorkspaceProject, fileName: string): boolean {
    if (!project.configSource || !project.configFileName) return false;
    if (!this.isFileWithinDirectory(fileName, project.directory)) return false;
    const key = this.snapshot.key(fileName);
    const parsed = ts.parseJsonSourceFileConfigFileContent(project.configSource, {
      useCaseSensitiveFileNames: this.snapshot.metadata.caseSensitive,
      readDirectory: this.snapshot.readDirectory,
      fileExists: this.snapshot.configurationFileExists,
      readFile: this.snapshot.readConfigurationFile,
    }, project.directory, undefined, project.configFileName);
    return parsed.fileNames.some((candidate) => this.snapshot.key(candidate) === key);
  }

  private projectFor(fileName: string): WorkspaceProject {
    this.snapshot.refreshMirrors();
    for (const [key, project] of this.viewProjects) {
      if (!this.snapshot.mirrors.has(key)) { project.worker?._languageService.dispose(); this.viewProjects.delete(key); }
    }
    for (const project of this.projects.values()) {
      if (!project.dynamicFileNames?.size) continue;
      for (const dynamicFile of Array.from(project.dynamicFileNames)) {
        if (!this.snapshot.mirrors.has(this.snapshot.key(dynamicFile))) {
          project.dynamicFileNames.delete(dynamicFile);
        }
      }
    }
    const normalized = canonicalUri(fileName);
    const key = this.snapshot.key(normalized);
    const candidates = Array.from(this.projects.values()).filter((project) =>
      project.parsed.fileNames.some((source) => this.snapshot.key(source) === key)
      || Array.from(project.dynamicFileNames ?? []).some((source) => this.snapshot.key(source) === key));
    candidates.sort((left, right) => right.directory.length - left.directory.length
      || Number(/(?:tsconfig|jsconfig)\.json$/.test(right.configFileName!)) - Number(/(?:tsconfig|jsconfig)\.json$/.test(left.configFileName!)));
    if (candidates[0]) return candidates[0];
    if (this.snapshot.sourceNames().some((source) => this.snapshot.key(source) === key)) return this.defaultProject;
    if (!this.snapshot.mirrors.has(key)) return this.defaultProject;
    // A newly created or unindexed workspace file opened as a mirror should still
    // inherit its owning tsconfig.json (paths, strict, JSX, sibling symbols).
    if (normalized.startsWith("file:") && !isDependency(normalized)) {
      const matchingProjects = Array.from(this.projects.values())
        .filter((project) => this.isFileWithinDirectory(normalized, project.directory))
        .sort((left, right) => right.directory.length - left.directory.length
          || Number(/(?:tsconfig|jsconfig)\.json$/.test(right.configFileName!)) - Number(/(?:tsconfig|jsconfig)\.json$/.test(left.configFileName!)));
      for (const project of matchingProjects) {
        if (this.matchesProjectConfig(project, normalized)) {
          project.dynamicFileNames ??= new Set<string>();
          project.dynamicFileNames.add(normalized);
          return project;
        }
      }
    }
    // Diff excerpts, dependency viewers and standalone buffers keep an isolated
    // native root out of the workspace program.
    let project = this.viewProjects.get(key);
    if (!project) {
      project = { directory: parentUri(normalized), parsed: { options: this.createData.compilerOptions, fileNames: [normalized], errors: [] } };
      this.viewProjects.set(key, project);
    }
    return project;
  }

  private workerFor(fileName: string): WorkspaceProjectWorker {
    const project = this.projectFor(fileName);
    return project.worker ??= new WorkspaceProjectWorker(this.snapshot, project, this, this.createData);
  }

  private projectReferencesTarget(project: WorkspaceProject, target: WorkspaceProject): boolean {
    if (!target.configFileName) return false;
    const targetKey = this.snapshot.key(target.configFileName);
    return (project.parsed.projectReferences ?? []).some((reference) => {
      const resolved = ts.resolveProjectReferencePath(reference);
      const configPath = resolved.endsWith(".json") ? resolved : `${resolved.replace(/\/$/, "")}/tsconfig.json`;
      return this.snapshot.key(configPath) === targetKey;
    });
  }

  private relatedWorkers(fileName: string): WorkspaceProjectWorker[] {
    const owner = this.workerFor(fileName);
    const ownerProject = owner.project;
    const workers = new Set([owner]);
    const fileKey = this.snapshot.key(fileName);
    for (const project of [...this.projects.values(), this.defaultProject]) {
      if (project === ownerProject) continue;
      const ownsOrIncludesFile = project.parsed.fileNames.some((source) => this.snapshot.key(source) === fileKey)
        || Array.from(project.dynamicFileNames ?? []).some((source) => this.snapshot.key(source) === fileKey);
      const linkedByReference = this.projectReferencesTarget(project, ownerProject)
        || this.projectReferencesTarget(ownerProject, project);
      const relevant = Boolean(project.worker) || ownsOrIncludesFile || linkedByReference
        || (project === this.defaultProject && this.projects.size === 0);
      if (!relevant) continue;
      const worker = project.worker ??= new WorkspaceProjectWorker(this.snapshot, project, this, this.createData);
      if (worker._languageService.getProgram()?.getSourceFile(fileName)) workers.add(worker);
    }
    return Array.from(workers);
  }

  private mergeLocations<T extends { fileName: string; textSpan: { start: number; length: number } }>(groups: readonly (readonly T[] | undefined)[]): T[] {
    const locations = new Map<string, T>();
    for (const group of groups) {
      for (const location of group ?? []) {
        locations.set(`${this.snapshot.key(location.fileName)}:${location.textSpan.start}:${location.textSpan.length}`, location);
      }
    }
    return Array.from(locations.values());
  }

  getSyntacticDiagnostics(fileName: string) { return this.workerFor(fileName).getSyntacticDiagnostics(fileName); }
  getSemanticDiagnostics(fileName: string) { return this.workerFor(fileName).getSemanticDiagnostics(fileName); }
  getSuggestionDiagnostics(fileName: string) { return this.workerFor(fileName).getSuggestionDiagnostics(fileName); }
  getCompilerOptionsDiagnostics(fileName: string) { return this.workerFor(fileName).getCompilerOptionsDiagnostics(fileName); }
  getCompletionsAtPosition(fileName: string, position: number) { return this.workerFor(fileName).getCompletionsAtPosition(fileName, position); }
  getCompletionEntryDetails(fileName: string, position: number, entry: string) { return this.workerFor(fileName).getCompletionEntryDetails(fileName, position, entry); }
  getSignatureHelpItems(fileName: string, position: number, options: object) { return this.workerFor(fileName).getSignatureHelpItems(fileName, position, options); }
  getQuickInfoAtPosition(fileName: string, position: number) { return this.workerFor(fileName).getQuickInfoAtPosition(fileName, position); }
  getDocumentHighlights(fileName: string, position: number, filesToSearch: string[]) { return this.workerFor(fileName).getDocumentHighlights(fileName, position, filesToSearch); }
  getDefinitionAtPosition(fileName: string, position: number) { return this.workerFor(fileName).getDefinitionAtPosition(fileName, position); }
  async getReferencesAtPosition(fileName: string, position: number) {
    return this.mergeLocations(await Promise.all(this.relatedWorkers(fileName).map((worker) => worker.getReferencesAtPosition(fileName, position))));
  }
  getNavigationTree(fileName: string) { return this.workerFor(fileName).getNavigationTree(fileName); }
  getFormattingEditsForDocument(fileName: string, options: object) { return this.workerFor(fileName).getFormattingEditsForDocument(fileName, options); }
  getFormattingEditsForRange(fileName: string, start: number, end: number, options: object) { return this.workerFor(fileName).getFormattingEditsForRange(fileName, start, end, options); }
  getFormattingEditsAfterKeystroke(fileName: string, position: number, ch: string, options: object) { return this.workerFor(fileName).getFormattingEditsAfterKeystroke(fileName, position, ch, options); }
  async getRenameInfo(fileName: string, position: number, options: object) {
    const worker = this.workerFor(fileName);
    const info = await worker.getRenameInfo(fileName, position, options);
    if (!info.canRename) return info;
    const locations = isDependency(fileName) ? [] : await this.findRenameLocations(fileName, position, false, false, false);
    if (isDependency(fileName) || locations?.some((location) => isDependency(location.fileName))) {
      return { canRename: false, localizedErrorMessage: "不能重命名 node_modules 中的依赖声明；可以重命名项目内的别名。" };
    }
    const readOnly = new Set(this.snapshot.metadata.readOnlyFileNames.map((source) => this.snapshot.key(source)));
    if (readOnly.has(this.snapshot.key(fileName)) || locations.some((location) => readOnly.has(this.snapshot.key(location.fileName)))) {
      return { canRename: false, localizedErrorMessage: "重命名涉及只读文件，无法修改全部引用。" };
    }
    return info;
  }
  async findRenameLocations(fileName: string, position: number, strings: boolean, comments: boolean, prefixAndSuffix: boolean) {
    return this.mergeLocations(await Promise.all(this.relatedWorkers(fileName).map((worker) => worker.findRenameLocations(fileName, position, strings, comments, prefixAndSuffix))));
  }
  getEmitOutput(fileName: string, emitOnlyDtsFiles?: boolean, forceDtsEmit?: boolean) { return this.workerFor(fileName).getEmitOutput(fileName, emitOnlyDtsFiles, forceDtsEmit); }
  getCodeFixesAtPosition(fileName: string, start: number, end: number, codes: number[], options: object) { return this.workerFor(fileName).getCodeFixesAtPosition(fileName, start, end, codes, options); }
  async getWorkspaceCodeFixesAtPosition(fileName: string, start: number, end: number, codes: number[], options: object): Promise<import("./workspace-typescript-contract").WorkspaceTypeScriptCodeFixResult> {
    const worker = this.workerFor(fileName);
    const snapshot = this.snapshot;
    const workspaceRoot = snapshot.metadata.workspaceRoot;
    const readOnly = new Set(snapshot.metadata.readOnlyFileNames.map(source => snapshot.key(source)));
    const documents = new Map([...snapshot.fileNames(), ...[...snapshot.mirrors.values()].map(model => model.uri.toString())].map(source => {
      const key = snapshot.key(source);
      return [key, { fileName: source, content: snapshot.readFile(source),
        modelVersion: snapshot.mirrors.get(key)?.version, readOnly: readOnly.has(key) || isDependency(source) }];
    }));
    // Native TS computes synchronously before returning its promise. Capture
    // target contents before yielding to a later updateExtraLibs/mirror RPC.
    const fixes: readonly TS.CodeFixAction[] = await worker.getCodeFixesAtPosition(fileName, start, end, codes, options);
    const targets = new Set(fixes.flatMap(fix => fix.changes.map(change => snapshot.key(change.fileName))));
    return { workspaceRoot, fixes, documents: [...targets].flatMap(key => {
      const document = documents.get(key);
      return document?.content === undefined ? [] : [{ ...document, content: document.content }];
    }) };
  }
  provideInlayHints(fileName: string, start: number, end: number) { return this.workerFor(fileName).provideInlayHints(fileName, start, end); }
  getScriptText(fileName: string) { return this.workerFor(fileName).getScriptText(fileName); }
  getLibFiles() { return this.workerFor(this.snapshot.sourceNames()[0] ?? (this.snapshot.metadata.workspaceRoot || "file:///")).getLibFiles(); }
  async getConfigurationFileRequests(): Promise<string[]> { return this.snapshot.requestedConfigurationFiles(); }
  async getDependencyFileRequests(): Promise<string[]> {
    this.snapshot.refreshMirrors();
    for (const project of [...this.projects.values(), this.defaultProject]) {
      const worker = project.worker ??= new WorkspaceProjectWorker(this.snapshot, project, this, this.createData);
      worker._languageService.getProgram();
    }
    return this.snapshot.requestedDependencyFiles();
  }
  async getConfigurationDiagnostics(): Promise<Array<{ path: string; message: string }>> {
    return Array.from(this.projects.values()).flatMap((project) => project.parsed.errors.map((diagnostic) => ({
      path: project.configFileName!,
      message: ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n"),
    })));
  }
  async updateExtraLibs(extraLibs: IExtraLibs): Promise<void> {
    // Explicit index synchronization and Monaco's scheduled notification can
    // deliver the same versioned snapshot. Keep its native compiler program.
    const current = this.createData.extraLibs;
    const names = Object.keys(extraLibs);
    if (names.length === Object.keys(current).length && names.every((name) =>
      current[name]?.version === extraLibs[name].version && current[name]?.content === extraLibs[name].content)) return;
    for (const project of [...this.projects.values(), ...this.viewProjects.values(), this.defaultProject]) project.worker?._languageService.dispose();
    this.createData = { ...this.createData, extraLibs };
    this.snapshot = new WorkspaceSnapshot(this.context, extraLibs);
    this.snapshot.refreshMirrors();
    this.projects.clear();
    this.viewProjects.clear();
    this.defaultProject = this.createDefaultProject();
    this.buildProjects();
  }
}

export function createWorkspaceTypeScriptService(context: WorkspaceTypeScriptContext, createData: WorkspaceTypeScriptCreateData): WorkspaceTypeScriptService {
  return new WorkspaceTypeScriptService(context, createData);
}
