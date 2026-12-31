/* @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LanguageProvider } from "../i18n";
import { fetchWithTimeout } from "../protocol/api";
import type { WorkspacePullRequestDetail } from "../protocol/workspace-prs";
import { PullRequestMergeModal } from "./PullRequestWorkflowWidgets";

vi.mock("../protocol/api", async (load) => ({
  ...await load<typeof import("../protocol/api")>(),
  fetchWithTimeout: vi.fn(),
}));

const readPreferences = vi.mocked(fetchWithTimeout);
const pr: WorkspacePullRequestDetail = {
  provider: "github", owner: "org", repo: "repo", number: 27, title: "Update",
  state: "OPEN", url: "https://github.com/org/repo/pull/27", verifiedRemote: true,
  baseRefName: "main", headRefName: "feature", headRefOid: "a".repeat(40),
  mergeable: "MERGEABLE", mergeStateStatus: "CLEAN",
};

function mountDialog(overrides: Partial<WorkspacePullRequestDetail> = {}, open = true) {
  const onMerge = vi.fn().mockResolvedValue({ ok: true });
  const onToggleAutoMerge = vi.fn().mockResolvedValue({ ok: true });
  const props = { onMerge, onToggleAutoMerge, onClose: vi.fn(), onSendCliToChat: vi.fn() };
  const dialog = (changes: Partial<WorkspacePullRequestDetail>, visible: boolean) => (
    <LanguageProvider locale="en-US">
      <PullRequestMergeModal {...props} open={visible} detail={{ ...pr, ...changes }} />
    </LanguageProvider>
  );
  const view = render(dialog(overrides, open));
  return { ...props, update: (changes = {}, visible = true) => view.rerender(dialog(changes, visible)) };
}

function pendingPreference() {
  let resolve!: (response: Response) => void;
  readPreferences.mockReturnValueOnce(new Promise((done) => { resolve = done; }));
  return async (method: string) => {
    await act(async () => { resolve(Response.json({ pull_request_merge_method: method })); });
  };
}

const selected = () => screen.queryByRole("radio", { checked: true })?.textContent;
const confirm = () => screen.getByTestId("pr-confirm-merge-btn") as HTMLButtonElement;
const autoMerge = () => screen.getByTestId("pr-auto-merge-btn") as HTMLButtonElement;

afterEach(() => {
  cleanup();
  readPreferences.mockReset();
});

describe("PullRequestMergeModal", () => {
  it("reloads the saved method on open and passes it to merge with the current head", async () => {
    readPreferences.mockResolvedValueOnce(Response.json({ pull_request_merge_method: "squash" }))
      .mockResolvedValueOnce(Response.json({ pull_request_merge_method: "merge" }));
    const { onMerge, update } = mountDialog({}, false);
    expect(readPreferences).not.toHaveBeenCalled();
    update();
    await waitFor(() => expect(selected()).toContain("Squash and merge"));
    expect(String(readPreferences.mock.calls[0][0])).toMatch(/\/api\/settings\/git$/);
    await act(async () => { fireEvent.click(confirm()); });
    expect(onMerge).toHaveBeenCalledWith({ method: "squash", headSha: pr.headRefOid });
    fireEvent.click(screen.getByRole("radio", { name: /Rebase and merge/ }));
    update({}, false);
    update();
    await waitFor(() => expect(selected()).toContain("Merge commit"));
    expect(readPreferences).toHaveBeenCalledTimes(2);
  });

  it("uses rebase for auto-merge if it is the only allowed method", async () => {
    readPreferences.mockResolvedValueOnce(Response.json({ pull_request_merge_method: "squash" }));
    const { onToggleAutoMerge } = mountDialog({ allowMergeCommit: false, allowSquashMerge: false, allowRebaseMerge: true });
    expect(selected()).toContain("Rebase and merge");
    expect(screen.queryByText(/Fallback strategy: Squash/)).toBeNull();
    await act(async () => { fireEvent.click(autoMerge()); });
    expect(onToggleAutoMerge).toHaveBeenCalledWith({ enabled: true, method: "rebase", headSha: pr.headRefOid });
  });

  it("uses an allowed fallback when the saved method or the current choice becomes unavailable", async () => {
    readPreferences.mockResolvedValueOnce(Response.json({ pull_request_merge_method: "squash" }));
    const { update } = mountDialog({ allowSquashMerge: false });
    await waitFor(() => expect(selected()).toContain("Merge commit"));
    fireEvent.click(screen.getByRole("radio", { name: /Rebase and merge/ }));
    update({ allowRebaseMerge: false, allowMergeCommit: false });
    expect(selected()).toContain("Squash and merge");
    expect(readPreferences).toHaveBeenCalledTimes(1);
  });

  it("does not merge before the read completes or overwrite a manual selection with a late read", async () => {
    const resolve = pendingPreference();
    const { onMerge } = mountDialog();
    expect(confirm().disabled).toBe(true);
    expect(autoMerge().disabled).toBe(true);
    fireEvent.click(screen.getByRole("radio", { name: /Rebase and merge/ }));
    expect(confirm().disabled).toBe(false);
    await resolve("squash");
    expect(selected()).toContain("Rebase and merge");
    await act(async () => { fireEvent.click(confirm()); });
    expect(onMerge).toHaveBeenCalledWith({ method: "rebase", headSha: pr.headRefOid });
  });

  it("discards overrides and stale reads across repositories with equal PR numbers", async () => {
    const resolve = pendingPreference();
    readPreferences.mockResolvedValueOnce(Response.json({ pull_request_merge_method: "squash" }));
    const { update } = mountDialog();
    fireEvent.click(screen.getByRole("radio", { name: /Rebase and merge/ }));
    update({ repo: "other", url: "https://github.com/org/other/pull/27" });
    expect(readPreferences.mock.calls[0][1]?.signal?.aborted).toBe(true);
    await waitFor(() => expect(selected()).toContain("Squash and merge"));
    await resolve("merge");
    expect(selected()).toContain("Squash and merge");
  });

  it("keeps merge blocked when the repository allows no methods but can turn off existing auto-merge", async () => {
    readPreferences.mockResolvedValueOnce(Response.json({ pull_request_merge_method: "squash" }));
    const none = { allowMergeCommit: false, allowSquashMerge: false, allowRebaseMerge: false };
    const { update, onToggleAutoMerge } = mountDialog(none);
    await act(async () => {});
    expect(selected()).toBeUndefined();
    expect(confirm().disabled).toBe(true);
    expect(autoMerge().disabled).toBe(true);
    update({ ...none, autoMergeRequest: { enabled: true } });
    await act(async () => { fireEvent.click(autoMerge()); });
    expect(onToggleAutoMerge).toHaveBeenCalledWith(expect.objectContaining({ enabled: false }));
  });

  it("falls back after a failed preferences read without bypassing the remote or SHA guards", async () => {
    readPreferences.mockRejectedValueOnce(new Error("offline"));
    const { update } = mountDialog({ verifiedRemote: false });
    await waitFor(() => expect(selected()).toContain("Merge commit"));
    expect(confirm().disabled).toBe(true);
    expect(autoMerge().disabled).toBe(true);
    update();
    expect(confirm().disabled).toBe(false);
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "bbbbbbb" } });
    expect(confirm().disabled).toBe(true);
    expect(screen.getByTestId("pr-merge-reasons").textContent).toContain("Head commit mismatch");
  });
});
