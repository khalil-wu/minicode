/* @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LanguageProvider } from "../i18n";
import { requestPullRequestCreate } from "../lib/changes-panel";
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

describe("PullRequestsModal creation defaults", () => {
  const draft = () => screen.getByRole("checkbox", { name: "Create as draft PR" }) as HTMLInputElement;
  const base = () => screen.getByLabelText("Base branch") as HTMLInputElement;
  const toggle = () => fireEvent.click(screen.getByTestId("pr-create-toggle"));
  const delivery = (branch: string, preferred?: boolean) => Response.json({
    branch,
    registration_id: "registration-" + branch,
    preferences: { create_draft_pull_requests: preferred },
  });

  function mount(read: (root: string) => Promise<Response> | Response) {
    const posts: Record<string, unknown>[] = [];
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      if (url.pathname === "/api/workspace/git/delivery") {
        if (init?.method !== "POST") return read(url.searchParams.get("workspace_root")!);
        posts.push(JSON.parse(String(init.body)));
        return Response.json({ ok: true });
      }
      if (url.pathname === "/api/workspace/git/branches") {
        return Response.json({ branches: ["main", "develop"], default_branch: "develop" });
      }
      return Response.json({ available: true, eligible: true, authenticated: true, items: [] });
    }));
    render(<LanguageProvider locale="en-US"><PullRequestsModal open onClose={vi.fn()} /></LanguageProvider>);
    return posts;
  }

  it.each([true, false, undefined])("uses the saved draft preference %s in the create action", async (preferred) => {
    const posts = mount(() => delivery("feature", preferred));
    toggle();
    await screen.findByText("feature");
    expect(draft().checked).toBe(preferred ?? true);
    fireEvent.change(screen.getByLabelText("Title"), { target: { value: "Update" } });
    fireEvent.click(screen.getByRole("button", { name: preferred === false ? "Create pull request" : "Create draft PR" }));
    await waitFor(() => expect(screen.queryByTestId("pr-create-form")).toBeNull());
    expect(posts).toEqual([expect.objectContaining({
      action: preferred === false ? "create_pr" : "draft_pr",
      base: "develop", expected_branch: "feature", expected_registration_id: "registration-feature",
    })]);
  });

  it("preserves explicit shortcut choices before and after opening, then restores the generic default", async () => {
    requestPullRequestCreate(false);
    mount(() => delivery("feature", true));
    await screen.findByText("feature");
    expect(draft().checked).toBe(false);
    act(() => requestPullRequestCreate(true));
    expect(draft().checked).toBe(true);
    act(() => requestPullRequestCreate(false));
    expect(draft().checked).toBe(false);
    toggle();
    toggle();
    await screen.findByText("feature");
    expect(draft().checked).toBe(true);
  });

  it("keeps manual edits while loading and blocks premature submission", async () => {
    let resolve!: (response: Response) => void;
    const pending = new Promise<Response>((done) => { resolve = done; });
    const posts = mount(() => pending);
    toggle();
    fireEvent.change(screen.getByLabelText("Title"), { target: { value: "Update" } });
    fireEvent.change(base(), { target: { value: "release" } });
    fireEvent.click(draft());
    fireEvent.submit(screen.getByTestId("pr-create-form"));
    expect(posts).toHaveLength(0);
    resolve(delivery("feature", true));
    await screen.findByText("feature");
    expect(base().value).toBe("release");
    expect(draft().checked).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "Create pull request" }));
    await waitFor(() => expect(posts).toEqual([expect.objectContaining({ action: "create_pr", base: "release" })]));
  });

  it("drops old choices and late responses after a repository switch", async () => {
    let resolve!: (response: Response) => void;
    const pending = new Promise<Response>((done) => { resolve = done; });
    mount((root) => root === "/workspace/repo-a" ? pending : delivery("feature-b", true));
    toggle();
    fireEvent.click(draft());
    fireEvent.change(base(), { target: { value: "release" } });
    act(() => useAppStore.setState({ workingDirectory: "/workspace/repo-b" }));
    await screen.findByText("feature-b");
    await act(async () => { resolve(delivery("feature-a", false)); });
    expect(screen.queryByText("feature-a")).toBeNull();
    expect(draft().checked).toBe(true);
    expect(base().value).toBe("develop");
  });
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
