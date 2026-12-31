/* @vitest-environment jsdom */
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { LanguageProvider } from "../i18n";
import { useAppStore } from "../stores";
import { defaultWorkbenchPreferences } from "../lib/workbench-preferences";
import { CodeReviewPage, isCodeReviewTestFilePath } from "./CodeReviewPage";

vi.mock("../hooks/useWebSocket", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../hooks/useWebSocket")>();
  return { ...actual, getWebSocket: () => null };
});

const patch = "@@ -1,1 +1,2 @@\n const x = 1;\n+const y = 2;";
const detail = {
  number: 42,
  title: "Collapse test files",
  state: "OPEN",
  headRefName: "feat",
  baseRefName: "main",
  headRefOid: "a".repeat(40),
  url: "https://github.com/org/repo/pull/42",
  comments: [],
  files: [
    { path: "src/app.ts", additions: 1, deletions: 0, patch },
    { path: "src/app.test.ts", additions: 1, deletions: 0, patch },
    { path: "tests/helper.py", additions: 1, deletions: 0, patch },
  ],
};

function stubFetch() {
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = init?.method || "GET";
    if (url.pathname === "/api/workspace/github/prs") {
      return Response.json({ available: true, eligible: true, authenticated: true, items: [detail], message: "" });
    }
    if (url.pathname === "/api/workspace/github/prs/42" && method === "GET") return Response.json(detail);
    if (url.pathname.includes("/pending-review")) return new Response("Not Found", { status: 404 });
    return Response.json({ ok: true });
  }));
}

beforeEach(() => {
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} unobserve() {} });
  localStorage.clear();
  useAppStore.setState({
    workbenchPreferences: { ...defaultWorkbenchPreferences },
    workingDirectory: "/workspace/repo",
    conversations: [],
    messages: [],
    conversationMessages: {},
    conversationStreaming: {},
    isStreaming: false,
    isConnected: true,
    sideChats: {},
  });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it("classifies Codex test paths", () => {
  for (const path of ["src/app.test.ts", "src/app.spec.tsx", "tests/helper.py", "__tests__/a.ts", "pkg/test_utils.py", "src/a_test.go"]) {
    expect(isCodeReviewTestFilePath(path), path).toBe(true);
  }
  for (const path of ["src/app.ts", "src/testimonial.ts", "src/latest.ts"]) {
    expect(isCodeReviewTestFilePath(path), path).toBe(false);
  }
});

it("keeps test diffs collapsed by default and expands them when the preference is off", async () => {
  stubFetch();
  const first = render(
    <LanguageProvider locale="en-US">
      <CodeReviewPage route={{ open: true, view: "workspace", prRef: null, initialNumber: 42 }} />
    </LanguageProvider>,
  );
  await screen.findByTestId("pr-file-toggle-diff:src/app.test.ts");
  expect(screen.queryByTestId("pr-file-diff:src/app.test.ts")).toBeNull();
  expect(screen.queryByTestId("pr-file-diff:tests/helper.py")).toBeNull();
  first.unmount();

  useAppStore.setState({
    workbenchPreferences: { ...defaultWorkbenchPreferences, codeReviewCollapseTestFiles: false },
  });
  render(
    <LanguageProvider locale="en-US">
      <CodeReviewPage route={{ open: true, view: "workspace", prRef: null, initialNumber: 42 }} />
    </LanguageProvider>,
  );
  await waitFor(() => expect(screen.getByTestId("pr-file-diff:src/app.test.ts")).toBeTruthy());
  expect(screen.getByTestId("pr-file-diff:tests/helper.py")).toBeTruthy();
  expect(screen.queryByTestId("pr-file-diff:src/app.ts")).toBeNull();
});
