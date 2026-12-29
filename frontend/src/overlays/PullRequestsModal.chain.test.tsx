/* @vitest-environment jsdom */
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LanguageProvider } from "../i18n";
import { useAppStore } from "../stores";
import { PullRequestsModal } from "./PullRequestsModal";

beforeEach(() => {
  localStorage.clear();
  useAppStore.setState({
    workingDirectory: "/workspace/repo-a",
    pullRequestsOpen: true,
    editorTabs: [],
    draft: "",
  });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("PullRequestsModal 49173 699097 alignment", () => {
  it("renders draftBranches, commentCount, partial banner, and retry recovery on error", async () => {
    let phase: "error" | "partial" | "partial-empty" = "error";
    let listCalls = 0;

    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      if (url.pathname === "/api/workspace/github/prs") {
        listCalls += 1;
        if (phase === "error") {
          return new Response("upstream unavailable", { status: 502 });
        }
        if (phase === "partial-empty") {
          return Response.json({
            available: true,
            eligible: true,
            authenticated: true,
            partial: true,
            items: [],
            message: "",
          });
        }
        return Response.json({
          available: true,
          eligible: true,
          authenticated: true,
          partial: true,
          items: [
            {
              number: 10,
              title: "Draft PR with comments",
              state: "OPEN",
              isDraft: true,
              headRefName: "feat/draft",
              baseRefName: "main",
              url: "https://github.com/org/repo/pull/10",
              comment_count: 3,
              additions: 12,
              deletions: 2,
            },
            {
              number: 11,
              title: "Single comment PR",
              state: "OPEN",
              isDraft: false,
              headRefName: "fix/bug",
              baseRefName: "develop",
              url: "https://github.com/org/repo/pull/11",
              comment_count: 1,
            },
          ],
          message: "",
        });
      }
      if (url.pathname.match(/\/api\/workspace\/github\/prs\/\d+$/)) {
        return Response.json({
          number: 10,
          title: "Draft PR with comments",
          state: "OPEN",
          isDraft: true,
          headRefName: "feat/draft",
          baseRefName: "main",
          url: "https://github.com/org/repo/pull/10",
          body: "Details",
          comment_count: 3,
          files: [],
          statusCheckRollup: [],
        });
      }
      return Response.json({ ok: true });
    }));

    const { rerender } = render(
      <LanguageProvider locale="en-US">
        <PullRequestsModal open={true} onClose={vi.fn()} />
      </LanguageProvider>,
    );

    // Error state shows 49173 message + retry button
    const errBox = await screen.findByTestId("pr-list-error");
    expect(errBox.textContent).toContain("Unable to load pull requests");
    expect(errBox.textContent).toContain("upstream unavailable");

    // Retry loads partial result with draftBranches and pluralized commentCount
    phase = "partial";
    fireEvent.click(screen.getByTestId("pr-list-retry"));

    const partialBanner = await screen.findByTestId("pr-partial-banner");
    expect(partialBanner.textContent).toContain("Some related reviews could not be loaded");
    expect(screen.getAllByText("feat/draft → main · Draft").length).toBeGreaterThanOrEqual(1);
    expect(screen.getByText("fix/bug → develop")).toBeTruthy();
    expect(screen.getByTestId("pr-row-comments:10").textContent).toContain("3 comments");
    expect(screen.getByTestId("pr-row-comments:11").textContent).toContain("1 comment");
    expect(listCalls).toBe(2);

    // Partial empty response still keeps the partial banner visible
    phase = "partial-empty";
    rerender(
      <LanguageProvider locale="en-US">
        <PullRequestsModal open={true} onClose={vi.fn()} />
      </LanguageProvider>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
    await waitFor(() => expect(listCalls).toBe(3));
    expect(await screen.findByTestId("pr-partial-banner")).toBeTruthy();
    expect(screen.queryByText("No open pull requests")).toBeNull();
  });
});
