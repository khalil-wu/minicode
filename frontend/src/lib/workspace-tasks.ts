import { readWorkspaceFile } from "../protocol/workspace";
import { cleanJsonc } from "../panels/workspace-editor-config";
import { useAppStore } from "../stores";

export type WorkspaceTaskSource = "npm" | "vscode" | "make";
export type WorkspaceTaskType = "shell" | "process" | "npm" | "make" | "composite";
export type WorkspaceTaskPlatform = "osx" | "linux" | "windows";
export type WorkspaceTaskPanelKind = "shared" | "dedicated" | "new";

export interface WorkspaceTaskPresentation {
  panel?: WorkspaceTaskPanelKind;
  reveal?: string;
  clear?: boolean;
  close?: boolean;
}

export interface WorkspaceTaskItem {
  id: string;
  label: string;
  command: string;
  source: WorkspaceTaskSource;
  detail?: string;
  type?: WorkspaceTaskType;
  rawCommand?: string;
  args?: string[];
  cwd?: string;
  env?: Record<string, string>;
  shellExecutable?: string;
  shellArgs?: string[];
  dependsOn?: string[];
  dependsOrder?: "parallel" | "sequence";
  presentation?: WorkspaceTaskPresentation;
  isBackground?: boolean;
  problemMatcher?: unknown;
  warnings?: string[];
}

export interface WorkspaceTaskDiscoveryError {
  file: string;
  message: string;
}

export interface DiscoverWorkspaceTasksResult {
  tasks: WorkspaceTaskItem[];
  errors: WorkspaceTaskDiscoveryError[];
}

export interface PendingWorkspaceTaskRequest {
  id: string;
  label: string;
  command: string;
  executionCommand: string;
  cwd?: string;
  env?: Record<string, string>;
  presentationPanel?: WorkspaceTaskPanelKind;
  isBackground?: boolean;
  workspaceRoot: string;
  conversationId: string;
  createdAt: number;
}

export const RUN_TERMINAL_TASK_EVENT = "minicode:terminal-run-task";
let pendingTerminalTask: PendingWorkspaceTaskRequest | null = null;

export function requestTerminalTask(request: PendingWorkspaceTaskRequest): void {
  const trimmed = request.executionCommand.trim();
  if (!trimmed || !request.workspaceRoot || !request.conversationId) return;
  pendingTerminalTask = {
    ...request,
    command: request.command.trim() || trimmed,
    executionCommand: trimmed,
  };
  if (typeof window !== "undefined") {
    window.dispatchEvent(new Event(RUN_TERMINAL_TASK_EVENT));
  }
}

export function consumeTerminalTask(): PendingWorkspaceTaskRequest | null {
  const req = pendingTerminalTask;
  pendingTerminalTask = null;
  return req;
}

export function peekTerminalTask(): PendingWorkspaceTaskRequest | null {
  return pendingTerminalTask;
}

export function requestTerminalTaskCommand(
  command: string,
  owner?: { workspaceRoot?: string; conversationId?: string; label?: string; cwd?: string },
): void {
  const trimmed = command.trim();
  if (!trimmed) return;
  const storeState = useAppStore.getState();
  const workspaceRoot = owner?.workspaceRoot ?? storeState.workingDirectory ?? "";
  const conversationId = owner?.conversationId ?? storeState.conversationId ?? "";
  if (!workspaceRoot || !conversationId) return;
  requestTerminalTask({
    id: `cmd:${trimmed}`,
    label: owner?.label || trimmed,
    command: trimmed,
    executionCommand: trimmed,
    cwd: owner?.cwd || workspaceRoot,
    workspaceRoot,
    conversationId,
    createdAt: Date.now(),
  });
}

export function consumeTerminalTaskCommand(): string | null {
  const req = consumeTerminalTask();
  return req ? req.executionCommand : null;
}

export function shellQuoteArg(arg: string): string {
  if (arg.length === 0) return "''";
  if (/^[a-zA-Z0-9._/:=-]+$/.test(arg)) return arg;
  return `'${arg.replace(/'/g, `'\\''`)}'`;
}

function detectWorkspacePlatform(): WorkspaceTaskPlatform {
  if (typeof navigator !== "undefined") {
    const plat = `${navigator.platform || ""} ${navigator.userAgent || ""}`.toLowerCase();
    if (plat.includes("win")) return "windows";
    if (plat.includes("mac") || plat.includes("darwin")) return "osx";
  }
  return "linux";
}

function workspaceBasename(workspaceRoot: string): string {
  const trimmed = workspaceRoot.replace(/[\\/]+$/, "");
  const parts = trimmed.split(/[\\/]/);
  return parts[parts.length - 1] || trimmed;
}

export function substituteTaskVariables(
  input: string,
  workspaceRoot: string,
  env?: Record<string, string>,
  warnings?: string[],
): string {
  if (!input.includes("${")) return input;
  const root = workspaceRoot || "";
  const basename = root ? workspaceBasename(root) : "";
  const sep = root.includes("\\") && !root.includes("/") ? "\\" : "/";
  return input.replace(/\$\{([^}]+)\}/g, (match, expr: string) => {
    if (expr === "workspaceFolder" || expr === "workspaceRoot") {
      return root || match;
    }
    if (expr === "workspaceFolderBasename" || expr === "workspaceRootFolderName") {
      return basename || match;
    }
    if (expr === "pathSeparator" || expr === "/") {
      return sep;
    }
    if (expr.startsWith("env:")) {
      const key = expr.slice(4);
      if (env && Object.prototype.hasOwnProperty.call(env, key)) {
        return env[key];
      }
      if (warnings) warnings.push(`Unresolved environment variable ${match}`);
      return match;
    }
    if (warnings) warnings.push(`Unsupported task variable ${match}`);
    return match;
  });
}

function normalizeArgEntry(entry: unknown): { value: string; quoting?: "escape" | "strong" | "weak" } | null {
  if (typeof entry === "string") return { value: entry };
  if (entry && typeof entry === "object" && !Array.isArray(entry)) {
    const rec = entry as { value?: unknown; quoting?: unknown };
    if (typeof rec.value === "string") {
      const quoting = rec.quoting === "escape" || rec.quoting === "strong" || rec.quoting === "weak"
        ? rec.quoting
        : undefined;
      return { value: rec.value, quoting };
    }
  }
  return null;
}

function normalizeEnvRecord(raw: unknown): Record<string, string> | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (!k) continue;
    if (typeof v === "string" || typeof v === "number" || typeof v === "boolean") {
      out[k] = String(v);
    }
  }
  return Object.keys(out).length ? out : undefined;
}

function normalizeDependsOn(raw: unknown): string[] | undefined {
  if (typeof raw === "string" && raw.trim()) return [raw.trim()];
  if (Array.isArray(raw)) {
    const items = raw
      .filter((item): item is string => typeof item === "string" && item.trim().length > 0)
      .map((item) => item.trim());
    return items.length ? items : undefined;
  }
  return undefined;
}

function normalizePresentation(raw: unknown): WorkspaceTaskPresentation | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const rec = raw as Record<string, unknown>;
  const panel = rec.panel === "shared" || rec.panel === "dedicated" || rec.panel === "new"
    ? rec.panel
    : undefined;
  const reveal = typeof rec.reveal === "string" ? rec.reveal : undefined;
  const clear = typeof rec.clear === "boolean" ? rec.clear : undefined;
  const close = typeof rec.close === "boolean" ? rec.close : undefined;
  if (!panel && !reveal && clear === undefined && close === undefined) return undefined;
  return { panel, reveal, clear, close };
}

function mergeTaskOptions(
  ...sources: Array<Record<string, unknown> | undefined>
): { cwd?: string; env?: Record<string, string>; shellExecutable?: string; shellArgs?: string[] } {
  let cwd: string | undefined;
  let env: Record<string, string> | undefined;
  let shellExecutable: string | undefined;
  let shellArgs: string[] | undefined;

  for (const src of sources) {
    if (!src || typeof src !== "object" || Array.isArray(src)) continue;
    if (typeof src.cwd === "string" && src.cwd.trim()) {
      cwd = src.cwd.trim();
    }
    const nextEnv = normalizeEnvRecord(src.env);
    if (nextEnv) {
      env = { ...(env || {}), ...nextEnv };
    }
    const shell = src.shell;
    if (shell && typeof shell === "object" && !Array.isArray(shell)) {
      const shellRec = shell as Record<string, unknown>;
      if (typeof shellRec.executable === "string" && shellRec.executable.trim()) {
        shellExecutable = shellRec.executable.trim();
      }
      if (Array.isArray(shellRec.args)) {
        shellArgs = shellRec.args.filter((a): a is string => typeof a === "string");
      }
    }
  }
  return { cwd, env, shellExecutable, shellArgs };
}

export function parsePackageJsonTasks(raw: string): WorkspaceTaskItem[] {
  if (!raw.trim()) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return [];
  const scripts = (parsed as { scripts?: unknown }).scripts;
  if (!scripts || typeof scripts !== "object" || Array.isArray(scripts)) return [];
  const tasks: WorkspaceTaskItem[] = [];
  for (const [name, script] of Object.entries(scripts as Record<string, unknown>)) {
    if (!name.trim() || typeof script !== "string" || !script.trim()) continue;
    const cmd = `npm run ${shellQuoteArg(name)}`;
    tasks.push({
      id: `npm:${name}`,
      label: `npm: ${name}`,
      command: cmd,
      rawCommand: "npm",
      args: ["run", name],
      type: "npm",
      source: "npm",
      detail: script.trim(),
    });
  }
  return tasks;
}

export function parseVsCodeTasksJsonc(
  raw: string,
  options?: { workspaceRoot?: string; platform?: WorkspaceTaskPlatform },
): WorkspaceTaskItem[] {
  if (!raw.trim()) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(cleanJsonc(raw));
  } catch {
    return [];
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return [];
  const rootObj = parsed as Record<string, unknown>;
  const rawTasks = rootObj.tasks;
  if (!Array.isArray(rawTasks)) return [];

  const workspaceRoot = options?.workspaceRoot ?? "";
  const platform = options?.platform ?? detectWorkspacePlatform();
  const topPlatform = (rootObj[platform] && typeof rootObj[platform] === "object" && !Array.isArray(rootObj[platform]))
    ? (rootObj[platform] as Record<string, unknown>)
    : undefined;
  const topOptions = rootObj.options as Record<string, unknown> | undefined;
  const topPlatformOptions = topPlatform?.options as Record<string, unknown> | undefined;

  const tasks: WorkspaceTaskItem[] = [];
  for (let i = 0; i < rawTasks.length; i++) {
    const entry = rawTasks[i];
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const baseRec = entry as Record<string, unknown>;
    const platOverride = (baseRec[platform] && typeof baseRec[platform] === "object" && !Array.isArray(baseRec[platform]))
      ? (baseRec[platform] as Record<string, unknown>)
      : undefined;
    const rec: Record<string, unknown> = platOverride ? { ...baseRec, ...platOverride } : baseRec;

    const warnings: string[] = [];
    const label = typeof rec.label === "string" && rec.label.trim()
      ? rec.label.trim()
      : typeof rec.taskName === "string" && rec.taskName.trim()
        ? rec.taskName.trim()
        : "";

    const rawType = typeof rec.type === "string" ? rec.type.trim().toLowerCase() : "shell";
    const mergedOpts = mergeTaskOptions(
      topOptions,
      topPlatformOptions,
      baseRec.options as Record<string, unknown> | undefined,
      platOverride?.options as Record<string, unknown> | undefined,
    );

    const resolvedEnv: Record<string, string> | undefined = mergedOpts.env
      ? Object.fromEntries(
        Object.entries(mergedOpts.env).map(([k, v]) => [
          k,
          substituteTaskVariables(v, workspaceRoot, undefined, warnings),
        ]),
      )
      : undefined;

    const resolvedCwd = mergedOpts.cwd
      ? substituteTaskVariables(mergedOpts.cwd, workspaceRoot, resolvedEnv, warnings)
      : undefined;

    const dependsOn = normalizeDependsOn(rec.dependsOn);
    const dependsOrder: "parallel" | "sequence" | undefined = rec.dependsOrder === "sequence"
      ? "sequence"
      : rec.dependsOrder === "parallel"
        ? "parallel"
        : undefined;
    const presentation = normalizePresentation(rec.presentation);
    const isBackground = typeof rec.isBackground === "boolean" ? rec.isBackground : undefined;
    const problemMatcher = rec.problemMatcher;

    let cmd = "";
    let taskType: WorkspaceTaskType = rawType === "process" ? "process" : rawType === "npm" ? "npm" : "shell";
    let rawCommand: string | undefined;
    let resolvedArgs: string[] | undefined;

    if (typeof rec.command === "string" && rec.command.trim()) {
      const substitutedCmd = substituteTaskVariables(rec.command.trim(), workspaceRoot, resolvedEnv, warnings);
      rawCommand = substitutedCmd;
      const argEntries = Array.isArray(rec.args)
        ? rec.args.map(normalizeArgEntry).filter((a): a is { value: string; quoting?: "escape" | "strong" | "weak" } => a !== null)
        : [];
      if (argEntries.length > 0) {
        resolvedArgs = argEntries.map((a) => substituteTaskVariables(a.value, workspaceRoot, resolvedEnv, warnings));
        const quotedArgs = resolvedArgs.map(shellQuoteArg);
        const cmdToken = taskType === "process" ? shellQuoteArg(substitutedCmd) : substitutedCmd;
        cmd = `${cmdToken} ${quotedArgs.join(" ")}`;
      } else {
        cmd = taskType === "process" ? shellQuoteArg(substitutedCmd) : substitutedCmd;
      }
    } else if (rawType === "npm" && typeof rec.script === "string" && rec.script.trim()) {
      const scriptName = substituteTaskVariables(rec.script.trim(), workspaceRoot, resolvedEnv, warnings);
      rawCommand = "npm";
      resolvedArgs = ["run", scriptName];
      cmd = `npm run ${shellQuoteArg(scriptName)}`;
      taskType = "npm";
    } else if (dependsOn && dependsOn.length > 0) {
      taskType = "composite";
      cmd = "";
    } else {
      continue;
    }

    if (rawType !== "shell" && rawType !== "process" && rawType !== "npm" && taskType !== "composite") {
      warnings.push(`Unsupported task type "${rawType}"; running as shell command`);
    }
    if (problemMatcher !== undefined) {
      warnings.push("problemMatcher is not yet parsed into editor diagnostics; output will appear in the task terminal.");
    }

    const detailParts: string[] = [];
    if (cmd) detailParts.push(cmd);
    else if (dependsOn?.length) detailParts.push(`dependsOn: ${dependsOn.join(", ")}`);
    if (resolvedCwd) detailParts.push(`cwd: ${resolvedCwd}`);

    tasks.push({
      id: `vscode:${i}:${label || cmd || (dependsOn?.join("+") ?? String(i))}`,
      label: label || cmd || `dependsOn(${dependsOn?.join(", ")})`,
      command: cmd,
      source: "vscode",
      detail: detailParts.join(" · "),
      type: taskType,
      rawCommand,
      args: resolvedArgs,
      cwd: resolvedCwd,
      env: resolvedEnv,
      shellExecutable: mergedOpts.shellExecutable,
      shellArgs: mergedOpts.shellArgs,
      dependsOn,
      dependsOrder,
      presentation,
      isBackground,
      problemMatcher,
      warnings: warnings.length ? warnings : undefined,
    });
  }
  return tasks;
}

export function parseMakefileTasks(raw: string): WorkspaceTaskItem[] {
  if (!raw.trim()) return [];
  const tasks: WorkspaceTaskItem[] = [];
  const seen = new Set<string>();
  const targetRegex = /^([a-zA-Z0-9][a-zA-Z0-9_.-]*)\s*:(?!=)/;
  for (const line of raw.split(/\r?\n/)) {
    if (!line || /^\s/.test(line) || line.startsWith("#")) continue;
    const match = targetRegex.exec(line);
    if (!match) continue;
    const target = match[1];
    if (target.startsWith(".") || seen.has(target)) continue;
    seen.add(target);
    tasks.push({
      id: `make:${target}`,
      label: `make: ${target}`,
      command: `make ${shellQuoteArg(target)}`,
      rawCommand: "make",
      args: [target],
      type: "make",
      source: "make",
      detail: `make ${target}`,
    });
  }
  return tasks;
}

function buildSingleStepCommand(task: WorkspaceTaskItem, workspaceRoot: string): string {
  let step = task.command.trim();
  if (!step) return "";

  if (task.shellExecutable) {
    const shellArgs = (task.shellArgs ?? ["-c"]).map(shellQuoteArg).join(" ");
    step = `${shellQuoteArg(task.shellExecutable)} ${shellArgs} ${shellQuoteArg(step)}`;
  }

  const envEntries = task.env ? Object.entries(task.env) : [];
  if (envEntries.length > 0) {
    const envPrefix = envEntries
      .map(([k, v]) => `${k}=${shellQuoteArg(v)}`)
      .join(" ");
    step = task.type === "process" ? `env ${envPrefix} ${step}` : `${envPrefix} ${step}`;
  }

  const targetCwd = task.cwd || workspaceRoot;
  if (targetCwd) {
    step = `(cd ${shellQuoteArg(targetCwd)} && ${step})`;
  }
  return step;
}

export function buildTaskExecutionCommand(
  task: WorkspaceTaskItem,
  allTasks: WorkspaceTaskItem[],
  workspaceRoot: string,
): { command: string; warnings: string[]; error?: string } {
  const warnings = [...(task.warnings ?? [])];
  const byLabel = new Map<string, WorkspaceTaskItem>();
  for (const candidate of allTasks) {
    if (!byLabel.has(candidate.label)) byLabel.set(candidate.label, candidate);
    if (!byLabel.has(candidate.id)) byLabel.set(candidate.id, candidate);
  }

  const visiting = new Set<string>();
  const compile = (current: WorkspaceTaskItem): { cmd: string; error?: string } => {
    const key = current.id || current.label;
    if (visiting.has(key)) {
      return { cmd: "", error: `Circular task dependency detected at "${current.label}".` };
    }
    visiting.add(key);
    try {
      const depCommands: string[] = [];
      for (const depName of current.dependsOn ?? []) {
        const depTask = byLabel.get(depName);
        if (!depTask) {
          return { cmd: "", error: `Dependent task "${depName}" was not found.` };
        }
        const compiledDep = compile(depTask);
        if (compiledDep.error) return compiledDep;
        if (compiledDep.cmd) depCommands.push(compiledDep.cmd);
      }

      const ownStep = buildSingleStepCommand(current, workspaceRoot);
      let depPrefix = "";
      if (depCommands.length === 1) {
        depPrefix = depCommands[0];
      } else if (depCommands.length > 1) {
        if (current.dependsOrder === "sequence") {
          depPrefix = depCommands.join(" && ");
        } else {
          // VS Code default dependsOrder is "parallel": run dependencies concurrently and wait before own command.
          depPrefix = `(${depCommands.map((c) => `(${c}) &`).join(" ")} wait)`;
        }
      }

      if (depPrefix && ownStep) {
        return { cmd: `${depPrefix} && ${ownStep}` };
      }
      return { cmd: ownStep || depPrefix };
    } finally {
      visiting.delete(key);
    }
  };

  const result = compile(task);
  if (result.error) {
    return { command: "", warnings, error: result.error };
  }
  const finalCommand = task.presentation?.clear && result.cmd
    ? `clear && ${result.cmd}`
    : result.cmd;
  return { command: finalCommand, warnings };
}

function isMissingFileError(error: unknown): boolean {
  const status = typeof (error as { status?: unknown })?.status === "number"
    ? (error as { status: number }).status
    : undefined;
  if (status === 404) return true;
  const message = error instanceof Error ? error.message : String(error ?? "");
  return /\b404\b|not found|enoent|no such file/i.test(message);
}

export async function discoverWorkspaceTasksDetailed(
  workspaceRoot: string,
  options?: { platform?: WorkspaceTaskPlatform },
): Promise<DiscoverWorkspaceTasksResult> {
  if (!workspaceRoot || typeof fetch !== "function") {
    return { tasks: [], errors: [] };
  }
  const errors: WorkspaceTaskDiscoveryError[] = [];
  const readOptional = async (rel: string): Promise<string> => {
    try {
      const file = await readWorkspaceFile(rel, workspaceRoot);
      return typeof file?.content === "string" ? file.content : "";
    } catch (error) {
      if (!isMissingFileError(error)) {
        const message = error instanceof Error ? error.message : String(error ?? "Failed to read file");
        errors.push({ file: rel, message });
      }
      return "";
    }
  };

  const [pkgRaw, vsRaw, makeRaw] = await Promise.all([
    readOptional("package.json"),
    readOptional(".vscode/tasks.json"),
    readOptional("Makefile"),
  ]);

  if (vsRaw.trim()) {
    try {
      JSON.parse(cleanJsonc(vsRaw));
    } catch (error) {
      errors.push({
        file: ".vscode/tasks.json",
        message: error instanceof Error ? error.message : "Invalid JSONC syntax",
      });
    }
  }
  if (pkgRaw.trim()) {
    try {
      JSON.parse(pkgRaw);
    } catch (error) {
      errors.push({
        file: "package.json",
        message: error instanceof Error ? error.message : "Invalid JSON syntax",
      });
    }
  }

  return {
    tasks: [
      ...parseVsCodeTasksJsonc(vsRaw, { workspaceRoot, platform: options?.platform }),
      ...parsePackageJsonTasks(pkgRaw),
      ...parseMakefileTasks(makeRaw),
    ],
    errors,
  };
}

export async function discoverWorkspaceTasks(workspaceRoot: string): Promise<WorkspaceTaskItem[]> {
  const result = await discoverWorkspaceTasksDetailed(workspaceRoot);
  return result.tasks;
}
