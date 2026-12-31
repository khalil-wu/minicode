/* @vitest-environment jsdom */
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { LanguageProvider } from "../i18n";
import { useAppStore } from "../stores";
import { defaultWorkbenchPreferences } from "../lib/workbench-preferences";
import { CodeReviewPage } from "./CodeReviewPage";

vi.mock("../hooks/useWebSocket", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../hooks/useWebSocket")>();
  return { ...actual, getWebSocket: () => null };
});

beforeEach(() => {
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} unobserve() {} });
  localStorage.clear();
  useAppStore.setState({
    workbenchPreferences: {
      ...defaultWorkbenchPreferences,
      codeReviewProvider: "gitlab",
      codeReviewInstance: "git.example.com",
    },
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

it("uses the configured Code Review provider and instance for workspace requests and persists provider pill switches", async () => {
  const urls: string[] = [];
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    urls.push(url.toString());
    return Response.json({ available: true, eligible: true, authenticated: true, items: [], message: "" });
  }));

  render(
    <LanguageProvider locale="en-US">
      <CodeReviewPage route={{ open: true, view: "workspace", prRef: null }} />
    </LanguageProvider>,
  );

  await waitFor(() => expect(urls.some((url) => url.includes("/api/workspace/gitlab/mrs"))).toBe(true));
  const gitlabList = new URL(urls.find((url) => url.includes("/api/workspace/gitlab/mrs"))!);
  expect(gitlabList.searchParams.get("provider")).toBe("gitlab");
  expect(gitlabList.searchParams.get("target_host")).toBe("git.example.com");
  expect(screen.getByTestId("cr-provider-toggle").textContent).toBe("GitLab");

  fireEvent.click(screen.getByTestId("cr-provider-toggle"));
  await waitFor(() => expect(useAppStore.getState().workbenchPreferences.codeReviewProvider).toBe("github"));
  expect(useAppStore.getState().workbenchPreferences.codeReviewInstance).toBe("github.com");
  await waitFor(() =>
    expect(urls.some((url) => url.includes("/api/workspace/github/prs") && url.includes("target_host=github.com"))).toBe(true),
  );
  expect(screen.getByTestId("cr-provider-toggle").textContent).toBe("GitHub");
});
