/* @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GitPanel } from "./GitPanel";
import { useAppStore } from "../stores";
import { bindWorkspaceOwnerRuntime } from "../protocol/workspace-owner";

const ROOT = "/fixture/git-generation";
type Generation = { body: { kind: string; expected_branch: string; expected_registration_id: string };
  owner: string; signal: AbortSignal; aborts: number; returned: boolean;
  resolve: (value: Response) => void; reject: (reason: unknown) => void };
let branch = "A", registration = "registration-A", respectAbort = false;
let generations: Generation[] = [];
let deliveryReads: Array<{ branch: string; registration: string; owner: string }> = [];
const reply = (data: unknown, status = 200) => new Response(JSON.stringify(data), {
  status, statusText: status === 200 ? "OK" : "Bad Gateway", headers: { "content-type": "application/json" },
});
const generated = (label: string) => ({ message: label, title: `${label} title`, body: `${label} body` });
const status = () => ({ is_git_repo: true, branch, repo_root: ROOT, remotes: ["origin"], upstream: `origin/${branch}`,
  commits: [], detached: false, session_id: "chain-session", conversation_id: useAppStore.getState().conversationId,
  registration_id: registration, environment_id: "chain-environment",
  github: { eligible: true, available: true, authenticated: true, host: "github.invalid", remote: true, message: "" },
  preferences: { branch_prefix: "codex/", always_force_push: false, create_draft_pull_requests: true,
    pull_request_merge_method: "merge", commit_instructions: "", pull_request_instructions: "" } });

beforeEach(() => {
  localStorage.clear(); branch = "A"; registration = "registration-A"; respectAbort = false;
  generations = []; deliveryReads = [];
  useAppStore.setState({ workingDirectory: ROOT, conversationId: "owner-one", activeBottomTab: "git", workspaceGit: null,
    gitOverviewInvalidation: { workspaceRoot: ROOT, version: 0 } });
  bindWorkspaceOwnerRuntime(() => ({ session_id: "chain-session", conversation_id: useAppStore.getState().conversationId ?? "", workspace_root: ROOT }));
  vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = new URL(String(input)), owner = url.searchParams.get("conversation_id") ?? "";
    expect(url.searchParams.get("workspace_root")).toBe(ROOT);
    expect(owner).toBe(useAppStore.getState().conversationId);
    if (init.method !== "POST") {
      if (url.pathname === "/api/workspace/git/status") return Promise.resolve(reply({ is_git_repo: true, branch, modified: [], staged: ["one.txt", "two.txt"], untracked: [] }));
      if (url.pathname === "/api/workspace/git/worktree") return Promise.resolve(reply({ is_git_repo: true, current_path: ROOT, worktrees: [] }));
      expect(url.pathname).toBe("/api/workspace/git/delivery");
      deliveryReads.push({ branch, registration, owner });
      return Promise.resolve(reply(status()));
    }
    // Only the generation transport is synthetic; real api timeout, owner,
    // GitPanel refresh and GitDelivery state/effects are exercised together.
    expect(url.pathname).toBe("/api/workspace/git/generate-message");
    expect(init.signal).toBeTruthy();
    const body = JSON.parse(String(init.body));
    expect(body.expected_branch).toBe(branch);
    expect(body.expected_registration_id).toBe(registration);
    return new Promise<Response>((resolve, reject) => {
      const request: Generation = { body, owner, signal: init.signal!, aborts: 0, returned: false,
        resolve: value => { request.returned = true; resolve(value); },
        reject: reason => { request.returned = true; reject(reason); } };
      const abort = () => { request.aborts += 1; if (respectAbort) request.reject(request.signal.reason); };
      request.signal.addEventListener("abort", abort, { once: true });
      generations.push(request);
      if (request.signal.aborted) abort();
    });
  }));
});
afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals(); bindWorkspaceOwnerRuntime(() => undefined); });

const field = (name: string) => screen.getByRole("textbox", { name }) as HTMLInputElement | HTMLTextAreaElement;
const button = (name: string) => screen.getByRole("button", { name, exact: true }) as HTMLButtonElement;
const change = (name: string, value: string) => fireEvent.change(field(name), { target: { value } });
async function ready() {
  render(<GitPanel />);
  await waitFor(() => expect(button("生成提交说明").disabled).toBe(false));
  fireEvent.click(screen.getByText("分支与推送", { selector: "summary" }));
  fireEvent.click(screen.getByText("创建草稿 PR", { selector: "summary" }));
  change("提交说明", "Original commit draft");
}
async function generate(pr = false) {
  const count = generations.length;
  fireEvent.click(button(pr ? "生成 PR 标题和说明" : "生成提交说明"));
  await waitFor(() => expect(generations.length).toBe(count + 1));
  expect(button("生成中…").disabled).toBe(true);
  return generations.at(-1)!;
}
async function refresh(nextBranch: string, nextRegistration = registration) {
  const count = deliveryReads.length;
  branch = nextBranch; registration = nextRegistration;
  fireEvent.click(button("刷新 Git 状态"));
  await waitFor(() => {
    expect(deliveryReads.length).toBeGreaterThan(count);
    expect(deliveryReads.at(-1)).toMatchObject({ branch, registration });
    expect(document.querySelector(".mc-git-overview > aside span[title]")?.getAttribute("title")).toBe(branch);
    expect(button("刷新 Git 状态").disabled).toBe(false);
  });
  await act(async () => {});
}
function recovered() {
  expect(screen.queryByRole("button", { name: "生成中…" })).toBeNull();
  for (const name of ["生成提交说明", "提交已暂存的 2 个文件", "切换 / 新建分支…", "推送"]) expect(button(name).disabled).toBe(false);
}
function drafts() {
  const saved = JSON.parse(localStorage.getItem(`minicode.git.draft:${ROOT}`)!);
  for (const [key, name] of [["message", "提交说明"], ["title", "PR 标题"], ["body", "PR 说明"]]) expect(saved[key]).toBe(field(name).value);
}
async function settle(request: Generation, outcome: string, label = "Old A result") {
  await act(async () => {
    if (outcome === "http-error") request.resolve(reply({ detail: "Old request HTTP 502" }, 502));
    else if (outcome === "timeout") request.reject(new Error("Late transport timeout after 60 seconds"));
    else request.resolve(reply(generated(label)));
  });
}

describe("real GitPanel refresh, owner and generation lifecycle", () => {
  it.each(["success", "http-error", "timeout"])("retires A after same-directory refresh and rejects its late %s", async outcome => {
    await ready(); const old = await generate(); await refresh("B");
    expect(old.signal.aborted).toBe(true); recovered();
    await settle(old, outcome);
    recovered(); expect(field("提交说明").value).toBe("Original commit draft");
    expect(screen.queryByRole("alert")).toBeNull(); drafts();
    const current = await generate();
    expect(current.body.expected_branch).toBe("B");
    await settle(current, "success", "New B result");
    recovered(); expect(field("提交说明").value).toBe("New B result"); drafts();
  });

  it("retires a changed registration even when branch and conversation remain the same", async () => {
    await ready(); const old = await generate(); await refresh("A", "registration-B");
    expect(old.signal.aborted).toBe(true); recovered();
    await settle(old, "success"); expect(field("提交说明").value).toBe("Original commit draft");
    const current = await generate(); expect(current.body.expected_registration_id).toBe("registration-B");
    await settle(current, "success", "New registration result"); recovered(); drafts();
  });

  it.each(["success", "http-error"])("does not let late A %s clear newer B busy", async outcome => {
    await ready(); const old = await generate(); await refresh("B"); recovered();
    const current = await generate();
    await settle(old, outcome);
    expect(old.returned).toBe(true); expect(current.signal.aborted).toBe(false);
    expect(button("生成中…").disabled).toBe(true);
    expect(field("提交说明").value).toBe("Original commit draft"); expect(screen.queryByRole("alert")).toBeNull();
    await settle(current, "success", "New B result"); recovered(); drafts();
  });

  it.each([false, true])("preserves PR fields after branch invalidation, user-edited=%s", async edited => {
    await ready(); const old = await generate(true);
    if (edited) { change("PR 标题", "Manually edited title"); change("PR 说明", "Manually edited body"); }
    await refresh("B"); expect(old.signal.aborted).toBe(true); recovered();
    await settle(old, "success"); recovered();
    expect(field("PR 标题").value).toBe(edited ? "Manually edited title" : "");
    expect(field("PR 说明").value).toBe(edited ? "Manually edited body" : "");
    expect(field("提交说明").value).toBe("Original commit draft"); drafts();
  });

  it.each([false, true])("keeps same-branch refresh generation alive and preserves edits=%s", async edited => {
    await ready(); const current = await generate();
    if (edited) change("提交说明", "Edited while generating");
    await refresh("A"); expect(current.signal.aborted).toBe(false); expect(button("生成中…").disabled).toBe(true);
    await settle(current, "success", "Current A result"); recovered();
    expect(field("提交说明").value).toBe(edited ? "Edited while generating" : "Current A result"); drafts();
  });

  it("shows a current HTTP error and finishes its own busy state", async () => {
    await ready(); const current = await generate(); await settle(current, "http-error");
    recovered(); expect(screen.getByRole("alert").textContent).toContain("Old request HTTP 502");
    expect(field("提交说明").value).toBe("Original commit draft"); drafts();
  });

  it("uses the real 60000ms timeout to end current generation", async () => {
    await ready(); respectAbort = true;
    // Only this completed-in-test block uses fake timers. Restore real timers
    // before the shared IndexedDB recovery/flush afterEach runs.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      fireEvent.click(button("生成提交说明"));
      expect(generations).toHaveLength(1);
      await act(async () => { await vi.advanceTimersByTimeAsync(60001); });
      expect(generations[0].signal.aborted).toBe(true);
      recovered(); expect(screen.getByRole("alert").textContent).toContain("请求超时：60 秒");
      expect(field("提交说明").value).toBe("Original commit draft"); drafts();
    } finally { vi.useRealTimers(); }
  });

  it("keeps owner cancellation and rejects an old response while the new owner is busy", async () => {
    await ready(); const old = await generate();
    await act(async () => useAppStore.setState({ conversationId: "owner-two" }));
    await waitFor(() => expect(deliveryReads.at(-1)?.owner).toBe("owner-two"));
    await waitFor(() => expect(button("生成提交说明").disabled).toBe(false));
    expect(old.signal.aborted).toBe(true); change("提交说明", "New owner draft");
    const current = await generate(); await settle(old, "success");
    expect(button("生成中…").disabled).toBe(true); expect(field("提交说明").value).toBe("New owner draft");
    await settle(current, "success", "New owner result"); recovered();
    expect(field("提交说明").value).toBe("New owner result"); drafts();
  });
});
