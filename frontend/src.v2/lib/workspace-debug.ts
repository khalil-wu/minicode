import { apiBase, authHeaders, errorMessageFromResponseText, fetchWithTimeout } from "../protocol/api";
import { appendWorkspaceOwner, workspaceRequestOwner } from "../protocol/workspace-owner";

export type DebugSessionStatus = "starting" | "running" | "paused" | "terminated" | "error";
export type DebugControlAction = "continue" | "next" | "stepIn" | "stepOut" | "terminate";

export interface DebugStackFrame {
  id: number;
  name: string;
  path: string;
  line: number;
}

export interface DebugVariable {
  name: string;
  value: string;
  type: string;
  variablesReference?: number;
}

export interface DebugSessionSnapshot {
  session_id: string;
  program: string;
  status: DebugSessionStatus;
  stop_reason: string;
  stop_description: string;
  exit_code: number | null;
  stack_frames: DebugStackFrame[];
  variables: DebugVariable[];
  breakpoints: Record<string, number[]>;
  breakpoint_conditions?: Record<string, Record<number, string>>;
  output: string;
  error: string;
}

const breakpointsByWorkspace = new Map<string, Map<string, Set<number>>>();
const conditionsByWorkspace = new Map<string, Map<string, Map<number, string>>>();
let activeSession: DebugSessionSnapshot | null = null;
const debugListeners = new Set<() => void>();

function normalizeRoot(workingDirectory: string): string {
  return workingDirectory.replace(/\\/g, "/").replace(/\/+$/, "");
}

function normalizeRelPath(relativePath: string): string {
  return relativePath.replace(/\\/g, "/").replace(/^\/+/, "");
}

function notifyDebugListeners(): void {
  for (const listener of debugListeners) {
    listener();
  }
}

export function subscribeWorkspaceDebug(listener: () => void): () => void {
  debugListeners.add(listener);
  return () => debugListeners.delete(listener);
}

export function getActiveDebugSession(): DebugSessionSnapshot | null {
  return activeSession;
}

export function setActiveDebugSession(snapshot: DebugSessionSnapshot | null): void {
  activeSession = snapshot;
  notifyDebugListeners();
}

export function getFileDebugBreakpoints(workingDirectory: string, relativePath: string): number[] {
  if (!workingDirectory || !relativePath) return [];
  const fileMap = breakpointsByWorkspace.get(normalizeRoot(workingDirectory));
  const lines = fileMap?.get(normalizeRelPath(relativePath));
  if (!lines) return [];
  return [...lines].sort((a, b) => a - b);
}

export function getFileBreakpointConditions(workingDirectory: string, relativePath: string): Record<number, string> {
  if (!workingDirectory || !relativePath) return {};
  const condMap = conditionsByWorkspace.get(normalizeRoot(workingDirectory))?.get(normalizeRelPath(relativePath));
  if (!condMap) return {};
  return Object.fromEntries(condMap.entries());
}

export function setDebugBreakpointCondition(
  workingDirectory: string,
  relativePath: string,
  line: number,
  condition: string,
): Record<number, string> {
  if (!workingDirectory || !relativePath || !Number.isInteger(line) || line < 1) return {};
  const rootKey = normalizeRoot(workingDirectory);
  const relKey = normalizeRelPath(relativePath);
  let wsConds = conditionsByWorkspace.get(rootKey);
  if (!wsConds) {
    wsConds = new Map();
    conditionsByWorkspace.set(rootKey, wsConds);
  }
  let fileConds = wsConds.get(relKey);
  if (!fileConds) {
    fileConds = new Map();
    wsConds.set(relKey, fileConds);
  }
  const clean = condition.trim();
  if (clean) fileConds.set(line, clean);
  else fileConds.delete(line);
  notifyDebugListeners();
  return Object.fromEntries(fileConds.entries());
}

export function listWorkspaceDebugBreakpoints(workingDirectory: string): Record<string, number[]> {
  if (!workingDirectory) return {};
  const fileMap = breakpointsByWorkspace.get(normalizeRoot(workingDirectory));
  if (!fileMap) return {};
  const result: Record<string, number[]> = {};
  for (const [path, lines] of fileMap.entries()) {
    if (lines.size > 0) {
      result[path] = [...lines].sort((a, b) => a - b);
    }
  }
  return result;
}

export function listWorkspaceBreakpointConditions(workingDirectory: string): Record<string, Record<number, string>> {
  if (!workingDirectory) return {};
  const wsConds = conditionsByWorkspace.get(normalizeRoot(workingDirectory));
  if (!wsConds) return {};
  const result: Record<string, Record<number, string>> = {};
  for (const [path, condMap] of wsConds.entries()) {
    if (condMap.size > 0) {
      result[path] = Object.fromEntries(condMap.entries());
    }
  }
  return result;
}

export function toggleDebugBreakpoint(workingDirectory: string, relativePath: string, line: number): number[] {
  if (!workingDirectory || !relativePath || !Number.isInteger(line) || line < 1) return [];
  const rootKey = normalizeRoot(workingDirectory);
  const relKey = normalizeRelPath(relativePath);
  let fileMap = breakpointsByWorkspace.get(rootKey);
  if (!fileMap) {
    fileMap = new Map();
    breakpointsByWorkspace.set(rootKey, fileMap);
  }
  let lines = fileMap.get(relKey);
  if (!lines) {
    lines = new Set();
    fileMap.set(relKey, lines);
  }
  if (lines.has(line)) {
    lines.delete(line);
    conditionsByWorkspace.get(rootKey)?.get(relKey)?.delete(line);
  } else {
    lines.add(line);
  }
  if (lines.size === 0) {
    fileMap.delete(relKey);
  }
  notifyDebugListeners();
  return lines.size > 0 ? [...lines].sort((a, b) => a - b) : [];
}

export function clearWorkspaceDebugBreakpoints(workingDirectory?: string): void {
  if (workingDirectory) {
    const key = normalizeRoot(workingDirectory);
    breakpointsByWorkspace.delete(key);
    conditionsByWorkspace.delete(key);
  } else {
    breakpointsByWorkspace.clear();
    conditionsByWorkspace.clear();
  }
  notifyDebugListeners();
}

export async function launchDebugSession(
  workingDirectory: string,
  options: { program: string; args?: string[]; stopOnEntry?: boolean },
): Promise<DebugSessionSnapshot> {
  const url = new URL("/api/workspace/debug/launch", apiBase());
  url.searchParams.set("workspace_root", workingDirectory);
  appendWorkspaceOwner(url, workspaceRequestOwner());
  const response = await fetchWithTimeout(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...authHeaders() },
    body: JSON.stringify({
      workspace_root: workingDirectory,
      program: normalizeRelPath(options.program),
      args: options.args ?? [],
      breakpoints: listWorkspaceDebugBreakpoints(workingDirectory),
      conditions: listWorkspaceBreakpointConditions(workingDirectory),
      stop_on_entry: Boolean(options.stopOnEntry),
    }),
  });
  if (!response.ok) {
    throw new Error(errorMessageFromResponseText(await response.text(), response.statusText));
  }
  const snapshot = (await response.json()) as DebugSessionSnapshot;
  setActiveDebugSession(snapshot);
  return snapshot;
}

export async function fetchDebugSessionSnapshot(
  workingDirectory: string,
  sessionId: string,
): Promise<DebugSessionSnapshot> {
  const url = new URL(`/api/workspace/debug/sessions/${encodeURIComponent(sessionId)}`, apiBase());
  url.searchParams.set("workspace_root", workingDirectory);
  appendWorkspaceOwner(url, workspaceRequestOwner());
  const response = await fetchWithTimeout(url, { headers: authHeaders() });
  if (!response.ok) {
    throw new Error(errorMessageFromResponseText(await response.text(), response.statusText));
  }
  const snapshot = (await response.json()) as DebugSessionSnapshot;
  setActiveDebugSession(snapshot);
  return snapshot;
}

export async function syncDebugBreakpoints(
  workingDirectory: string,
  sessionId: string,
  relativePath: string,
  lines: number[],
): Promise<DebugSessionSnapshot> {
  const url = new URL(`/api/workspace/debug/sessions/${encodeURIComponent(sessionId)}/breakpoints`, apiBase());
  url.searchParams.set("workspace_root", workingDirectory);
  appendWorkspaceOwner(url, workspaceRequestOwner());
  const response = await fetchWithTimeout(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...authHeaders() },
    body: JSON.stringify({
      path: normalizeRelPath(relativePath),
      lines,
      conditions: getFileBreakpointConditions(workingDirectory, relativePath),
    }),
  });
  if (!response.ok) {
    throw new Error(errorMessageFromResponseText(await response.text(), response.statusText));
  }
  const data = (await response.json()) as { session: DebugSessionSnapshot };
  setActiveDebugSession(data.session);
  return data.session;
}

export async function sendDebugControlAction(
  workingDirectory: string,
  sessionId: string,
  action: DebugControlAction,
): Promise<DebugSessionSnapshot> {
  const url = new URL(`/api/workspace/debug/sessions/${encodeURIComponent(sessionId)}/action`, apiBase());
  url.searchParams.set("workspace_root", workingDirectory);
  appendWorkspaceOwner(url, workspaceRequestOwner());
  const response = await fetchWithTimeout(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...authHeaders() },
    body: JSON.stringify({ action }),
  });
  if (!response.ok) {
    throw new Error(errorMessageFromResponseText(await response.text(), response.statusText));
  }
  const snapshot = (await response.json()) as DebugSessionSnapshot;
  setActiveDebugSession(snapshot);
  return snapshot;
}

export async function evaluateDebugExpression(
  workingDirectory: string,
  sessionId: string,
  expression: string,
  frameId?: number | null,
): Promise<{ result: string; type: string }> {
  const url = new URL(`/api/workspace/debug/sessions/${encodeURIComponent(sessionId)}/evaluate`, apiBase());
  url.searchParams.set("workspace_root", workingDirectory);
  appendWorkspaceOwner(url, workspaceRequestOwner());
  const response = await fetchWithTimeout(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...authHeaders() },
    body: JSON.stringify({ expression, frame_id: frameId ?? null }),
  });
  if (!response.ok) {
    throw new Error(errorMessageFromResponseText(await response.text(), response.statusText));
  }
  return (await response.json()) as { result: string; type: string };
}

export async function fetchFrameVariables(
  workingDirectory: string,
  sessionId: string,
  frameId: number,
): Promise<DebugVariable[]> {
  const url = new URL(
    `/api/workspace/debug/sessions/${encodeURIComponent(sessionId)}/frames/${frameId}/variables`,
    apiBase(),
  );
  url.searchParams.set("workspace_root", workingDirectory);
  appendWorkspaceOwner(url, workspaceRequestOwner());
  const response = await fetchWithTimeout(url, { headers: authHeaders() });
  if (!response.ok) {
    throw new Error(errorMessageFromResponseText(await response.text(), response.statusText));
  }
  const data = (await response.json()) as { variables?: DebugVariable[] };
  return Array.isArray(data?.variables) ? data.variables : [];
}

export async function fetchChildVariables(
  workingDirectory: string,
  sessionId: string,
  variablesReference: number,
): Promise<DebugVariable[]> {
  const url = new URL(
    `/api/workspace/debug/sessions/${encodeURIComponent(sessionId)}/variables/${variablesReference}`,
    apiBase(),
  );
  url.searchParams.set("workspace_root", workingDirectory);
  appendWorkspaceOwner(url, workspaceRequestOwner());
  const response = await fetchWithTimeout(url, { headers: authHeaders() });
  if (!response.ok) {
    throw new Error(errorMessageFromResponseText(await response.text(), response.statusText));
  }
  const data = (await response.json()) as { variables?: DebugVariable[] };
  return Array.isArray(data?.variables) ? data.variables : [];
}
