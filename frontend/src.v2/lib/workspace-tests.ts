import { apiBase, authHeaders, errorMessageFromResponseText, fetchWithTimeout } from "../protocol/api";
import { appendWorkspaceOwner, workspaceRequestOwner } from "../protocol/workspace-owner";

export type TestFramework = "pytest" | "vitest";
export type TestFrameworkFilter = "all" | TestFramework;
export type TestRunStatus = "idle" | "running" | "passed" | "failed" | "skipped" | "error" | "timeout";

export interface WorkspaceTestCase {
  id: string;
  name: string;
  line: number;
  command: string;
}

export interface WorkspaceTestSuite {
  path: string;
  framework: TestFramework;
  command: string;
  cases: WorkspaceTestCase[];
}

export interface WorkspaceTestDiscoveryResult {
  suites: WorkspaceTestSuite[];
  total_cases: number;
  truncated: boolean;
}

export interface WorkspaceTestRunResult {
  framework: TestFramework;
  path: string;
  case_name: string | null;
  status: TestRunStatus;
  exit_code: number;
  duration_ms: number;
  output: string;
  case_results: Record<string, TestRunStatus>;
}

export interface WorkspaceTestCaseState {
  status: TestRunStatus;
  durationMs?: number;
  output?: string;
  updatedAt: number;
}

export interface WorkspaceTestFileState {
  suiteStatus?: TestRunStatus;
  suiteDurationMs?: number;
  lastOutput?: string;
  cases: Record<string, WorkspaceTestCaseState>;
}

export interface LocalScannedTestCase {
  name: string;
  line: number;
}

const PY_TEST_FILE_RE = /(?:^|\/)test_[^/]+\.py$|(?:^|\/)[^/]+_test\.py$/;
const JS_TEST_FILE_RE = /\.(?:test|spec)\.(?:ts|tsx|js|jsx|mts|cts)$/i;
const PY_DEF_RE = /^([ \t]*)(?:async\s+)?def\s+(test_[A-Za-z0-9_]*)\s*\(/;
const PY_CLASS_RE = /^class\s+(Test[A-Za-z0-9_]*)\b/;
const JS_CASE_LINE_RE = /^[ \t]*(?:it|test)(?:\.(?:only|skip|concurrent|todo))?(?:\.each\([^)]*\))?\(\s*(["'`])((?:\\.|(?!\1).)+)\1/;

const testStateMap = new Map<string, WorkspaceTestFileState>();
const testListeners = new Set<() => void>();

function normalizeRelativeSuitePath(relativePath: string): string {
  return relativePath.replace(/\\/g, "/").replace(/^\/+/, "");
}

function testStateKey(workingDirectory: string, relativePath: string): string {
  const root = workingDirectory.replace(/\\/g, "/").replace(/\/+$/, "");
  return `${root}\0${normalizeRelativeSuitePath(relativePath)}`;
}

function notifyTestListeners(): void {
  for (const listener of testListeners) {
    listener();
  }
}

export function subscribeWorkspaceTestResults(listener: () => void): () => void {
  testListeners.add(listener);
  return () => testListeners.delete(listener);
}

export function getWorkspaceTestFileState(
  workingDirectory: string,
  relativePath: string,
): WorkspaceTestFileState | undefined {
  if (!workingDirectory || !relativePath) return undefined;
  return testStateMap.get(testStateKey(workingDirectory, relativePath));
}

export function clearWorkspaceTestResults(): void {
  testStateMap.clear();
  notifyTestListeners();
}

export function markWorkspaceTestRunning(
  workingDirectory: string,
  relativePath: string,
  caseName?: string | null,
): void {
  if (!workingDirectory || !relativePath) return;
  const key = testStateKey(workingDirectory, relativePath);
  const prev = testStateMap.get(key) ?? { cases: {} };
  const nextCases = { ...prev.cases };
  const now = Date.now();
  if (caseName) {
    nextCases[caseName] = { status: "running", updatedAt: now };
  }
  testStateMap.set(key, {
    ...prev,
    suiteStatus: caseName ? prev.suiteStatus : "running",
    cases: nextCases,
  });
  notifyTestListeners();
}

export function recordWorkspaceTestRunResult(
  workingDirectory: string,
  result: WorkspaceTestRunResult,
): void {
  if (!workingDirectory || !result.path) return;
  const key = testStateKey(workingDirectory, result.path);
  const prev = testStateMap.get(key) ?? { cases: {} };
  const nextCases = { ...prev.cases };
  const now = Date.now();
  for (const [name, status] of Object.entries(result.case_results ?? {})) {
    nextCases[name] = {
      status,
      durationMs: result.duration_ms,
      output: result.output,
      updatedAt: now,
    };
  }
  if (result.case_name && !nextCases[result.case_name]) {
    nextCases[result.case_name] = {
      status: result.status,
      durationMs: result.duration_ms,
      output: result.output,
      updatedAt: now,
    };
  }
  testStateMap.set(key, {
    suiteStatus: result.case_name ? prev.suiteStatus : result.status,
    suiteDurationMs: result.case_name ? prev.suiteDurationMs : result.duration_ms,
    lastOutput: result.output,
    cases: nextCases,
  });
  notifyTestListeners();
}

export function detectTestFrameworkForPath(path: string | undefined): TestFramework | null {
  if (!path) return null;
  const normalized = path.replace(/\\/g, "/");
  if (PY_TEST_FILE_RE.test(normalized)) return "pytest";
  if (JS_TEST_FILE_RE.test(normalized)) return "vitest";
  return null;
}

export function scanLocalTestCases(
  relativePath: string,
  content: string,
): { framework: TestFramework; cases: LocalScannedTestCase[] } | null {
  const framework = detectTestFrameworkForPath(relativePath);
  if (!framework) return null;

  const cases: LocalScannedTestCase[] = [];
  const lines = content.split(/\r?\n/);
  if (framework === "pytest") {
    let activeClass: string | null = null;
    for (let idx = 0; idx < lines.length; idx++) {
      const line = lines[idx];
      const classMatch = PY_CLASS_RE.exec(line);
      if (classMatch) {
        activeClass = classMatch[1];
        continue;
      }
      if (line.trim() && !line.startsWith(" ") && !line.startsWith("\t") && !line.trimStart().startsWith("#") && !line.trimStart().startsWith("@")) {
        activeClass = null;
      }
      const defMatch = PY_DEF_RE.exec(line);
      if (!defMatch) continue;
      const indent = defMatch[1];
      const fnName = defMatch[2];
      const name = indent.length > 0 && activeClass ? `${activeClass}.${fnName}` : fnName;
      cases.push({ name, line: idx + 1 });
    }
    return { framework, cases };
  }

  for (let idx = 0; idx < lines.length; idx++) {
    const match = JS_CASE_LINE_RE.exec(lines[idx]);
    if (!match) continue;
    const quote = match[1];
    const title = match[2].replaceAll(`\\${quote}`, quote).trim();
    if (!title) continue;
    cases.push({ name: title, line: idx + 1 });
  }
  return { framework, cases };
}

export async function fetchWorkspaceTests(workingDirectory: string): Promise<WorkspaceTestDiscoveryResult> {
  const url = new URL("/api/workspace/tests", apiBase());
  url.searchParams.set("workspace_root", workingDirectory);
  appendWorkspaceOwner(url, workspaceRequestOwner());
  const response = await fetchWithTimeout(url, { headers: authHeaders() });
  if (!response.ok) {
    throw new Error(errorMessageFromResponseText(await response.text(), response.statusText));
  }
  const data = (await response.json()) as Partial<WorkspaceTestDiscoveryResult>;
  return {
    suites: Array.isArray(data?.suites) ? data.suites : [],
    total_cases: typeof data?.total_cases === "number" ? data.total_cases : 0,
    truncated: Boolean(data?.truncated),
  };
}

export async function runWorkspaceTest(
  workingDirectory: string,
  options: {
    framework: TestFramework;
    path: string;
    caseName?: string | null;
    timeoutSeconds?: number;
  },
): Promise<WorkspaceTestRunResult> {
  const normalizedPath = normalizeRelativeSuitePath(options.path);
  markWorkspaceTestRunning(workingDirectory, normalizedPath, options.caseName ?? null);

  const url = new URL("/api/workspace/tests/run", apiBase());
  url.searchParams.set("workspace_root", workingDirectory);
  appendWorkspaceOwner(url, workspaceRequestOwner());
  try {
    const response = await fetchWithTimeout(
      url,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...authHeaders(),
        },
        body: JSON.stringify({
          workspace_root: workingDirectory,
          framework: options.framework,
          path: normalizedPath,
          case_name: options.caseName ?? null,
          timeout_seconds: options.timeoutSeconds ?? 60,
        }),
      },
      { timeoutMs: ((options.timeoutSeconds ?? 60) + 5) * 1000 },
    );
    if (!response.ok) {
      throw new Error(errorMessageFromResponseText(await response.text(), response.statusText));
    }
    const result = (await response.json()) as WorkspaceTestRunResult;
    recordWorkspaceTestRunResult(workingDirectory, result);
    return result;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    recordWorkspaceTestRunResult(workingDirectory, {
      framework: options.framework,
      path: normalizedPath,
      case_name: options.caseName ?? null,
      status: "error",
      exit_code: -1,
      duration_ms: 0,
      output: message,
      case_results: options.caseName ? { [options.caseName]: "error" } : {},
    });
    throw error;
  }
}

export function filterWorkspaceTestSuites(
  suites: readonly WorkspaceTestSuite[],
  query: string,
  framework: TestFrameworkFilter = "all",
): WorkspaceTestSuite[] {
  const needle = query.trim().toLowerCase();
  const filtered: WorkspaceTestSuite[] = [];
  for (const suite of suites) {
    if (framework !== "all" && suite.framework !== framework) continue;
    if (!needle) {
      filtered.push(suite);
      continue;
    }
    if (suite.path.toLowerCase().includes(needle)) {
      filtered.push(suite);
      continue;
    }
    const matchingCases = suite.cases.filter(
      (tc) => tc.name.toLowerCase().includes(needle) || tc.id.toLowerCase().includes(needle),
    );
    if (matchingCases.length > 0) {
      filtered.push({ ...suite, cases: matchingCases });
    }
  }
  return filtered;
}
