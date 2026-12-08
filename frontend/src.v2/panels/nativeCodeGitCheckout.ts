/*---------------------------------------------------------------------------------------------
 * Copyright (c) Microsoft Corporation. All rights reserved.
 * Licensed under the MIT License. See NOTICE.source-code-quick-input for provenance.
 *--------------------------------------------------------------------------------------------*/
import { DisposableStore } from "monaco-editor/base/common/lifecycle.js";
import { useAppStore } from "../stores";
import { apiBase, authHeaders, errorMessageFromResponseText, fetchWithTimeout } from "../protocol/api";
import { appendWorkspaceOwner, workspaceFileOwner, type WorkspaceRequestOwner } from "../protocol/workspace-owner";
import { captureWorkspaceGitRefreshOwner, isWorkspaceGitRefreshCurrent, refreshWorkspaceGitSnapshot } from "../lib/refreshWorkspaceGitSnapshot";
import { nativeCodeInput, withNativeCodeQuickInput } from "./NativeCodeQuickInput";
import type { ScmHistoryRef } from "./ScmHistoryPane";

type CheckoutAction = "create" | "createFrom" | "detached";
interface CheckoutPick {
  label: string; description?: string; detail?: string; type?: "separator";
  alwaysShow?: boolean; ref?: ScmHistoryRef; action?: CheckoutAction;
}
interface CheckoutStatus extends Partial<WorkspaceRequestOwner> {
  is_git_repo: boolean; branch: string; registration_id?: string;
}
interface CheckoutSnapshot { status: CheckoutStatus; refs: ScmHistoryRef[]; }

/** Repository.getHEADRef / headLabel: use a matching tag, otherwise eight commit
 * characters when HEAD is detached. The existing graph API owns the Git read. */
export async function nativeCodeDetachedHead(workspaceRoot: string, signal: AbortSignal) {
  const captured = captureWorkspaceGitRefreshOwner(workspaceRoot);
  const url = new URL("/api/workspace/git/log", apiBase());
  url.searchParams.set("workspace_root", workspaceRoot);
  url.searchParams.set("limit", "1");
  appendWorkspaceOwner(url, captured.owner);
  const response = await fetchWithTimeout(url, { headers: authHeaders(), signal });
  if (!response.ok) throw new Error(errorMessageFromResponseText(await response.text(), response.statusText));
  const history = await response.json() as { history_context?: { current?: ScmHistoryRef; refs?: ScmHistoryRef[] } };
  if (signal.aborted || !isWorkspaceGitRefreshCurrent(captured)) return;
  const head = history.history_context?.current;
  if (!head || head.id.startsWith("refs/")) return;
  const tag = history.history_context?.refs?.find(ref => ref.category === "tags" && ref.revision === head.revision);
  return { label: tag?.name || head.revision.substring(0, 8), icon: tag ? "tag" : "git-commit" };
}

// Installed git quickPick.ts: RefItem / RefProcessor and the default checkout types.
export function codeGitReferencePicks(refs: readonly ScmHistoryRef[], isEn: boolean, detached = false): CheckoutPick[] {
  const result: CheckoutPick[] = [];
  for (const category of ["branches", "remote branches", "tags"] as const) {
    if (detached && category === "tags") continue;
    const group = refs.filter(ref => ref.category === category && (detached || ref.name !== "origin/HEAD"));
    if (!group.length) continue;
    result.push({ type: "separator", label: isEn ? category : category === "branches" ? "分支" : category === "remote branches" ? "远程分支" : "标记" });
    for (const ref of group) {
      const shortCommit = ref.revision.substring(0, 7);
      const icon = category === "branches" ? "git-branch" : category === "remote branches" ? "cloud" : "tag";
      result.push({ ref, label: `$(${icon}) ${ref.name || shortCommit}`,
        description: category === "branches" ? shortCommit : category === "remote branches"
          ? isEn ? `Remote branch at ${shortCommit}` : `位于 ${shortCommit} 的远程分支`
          : isEn ? `Tag at ${shortCommit}` : `位于 ${shortCommit} 的标记` });
    }
  }
  return result;
}

/** Installed CommandCenter._checkout picker and disposal, with getRefs supplied
 * by the existing workspace owner-aware API instead of an extension-host repo. */
async function pickCheckout(load: (signal: AbortSignal) => Promise<CheckoutSnapshot>, isEn: boolean,
  signal: AbortSignal, detached = false, from = false) {
  return withNativeCodeQuickInput(signal, async (native, token) => {
    const disposables = new DisposableStore();
    const request = new AbortController();
    const picker = disposables.add(native.createQuickPick<CheckoutPick>({ useSeparators: true }));
    const actions: CheckoutPick[] = detached || from ? [] : [
      { action: "create", label: isEn ? "$(plus) Create new branch..." : "$(plus) 创建新分支...", description: "", alwaysShow: true },
      { action: "createFrom", label: isEn ? "$(plus) Create new branch from..." : "$(plus) 从...创建新分支", description: "", alwaysShow: true },
      { action: "detached", label: isEn ? "$(debug-disconnect) Checkout detached..." : "$(debug-disconnect) 签出分离的分支...", description: "", alwaysShow: true },
    ];
    picker.busy = true;
    picker.sortByLabel = false;
    picker.matchOnDetail = false;
    picker.placeholder = from ? isEn ? "Select a ref to create the branch from" : "选择要从中创建分支的引用"
      : detached ? isEn ? "Select a branch to checkout in detached mode" : "选择要在分离模式中签出的分支"
      : isEn ? "Select a branch or tag to checkout" : "选择要签出的分支或标记";
    let hidden = false;
    try {
      return await new Promise<{ pick: CheckoutPick; value: string; snapshot: CheckoutSnapshot } | undefined>((resolve, reject) => {
        let snapshot: CheckoutSnapshot | undefined;
        let refs: CheckoutPick[] = [];
        const update = () => { picker.items = picker.value === "" ? [...actions, ...refs]
          : actions.length === 0 ? refs : refs.length === 0 ? actions : [...refs, { type: "separator", label: "" }, ...actions]; };
        disposables.add(picker.onDidHide(() => { hidden = true; request.abort(); resolve(undefined); }));
        disposables.add(picker.onDidAccept(() => {
          const pick = picker.activeItems[0];
          if (snapshot && pick && !pick.type) resolve({ pick, value: picker.value, snapshot });
        }));
        disposables.add(picker.onDidChangeValue(update));
        disposables.add(token.onCancellationRequested(() => picker.hide()));
        picker.show();
        void load(request.signal).then(value => {
          if (hidden || token.isCancellationRequested) return;
          snapshot = value;
          refs = codeGitReferencePicks(value.refs, isEn, detached);
          update(); picker.busy = false;
        }, error => { if (!hidden && !token.isCancellationRequested) reject(error); });
      });
    } finally { hidden = true; request.abort(); disposables.dispose(); }
  });
}

// Installed git commands.ts / sanitizeBranchName (default branchWhitespaceChar).
export function sanitizeCodeGitBranchName(value: string) {
  return value && value.trim().replace(/^-+/, "").replace(/^\.|\/\.|\.\.|~|\^|:|\/$|\.lock$|\.lock\/|\\|\*|\s|^\s*$|\.$|\[|\]$/g, "-");
}

export async function nativeCodeGitCheckout(workspaceRoot: string, locale: string, signal: AbortSignal) {
  const isEn = locale === "en-US", captured = captureWorkspaceGitRefreshOwner(workspaceRoot);
  const current = () => !signal.aborted && isWorkspaceGitRefreshCurrent(captured);
  const cancelled = new AbortController();
  const cancel = () => cancelled.abort();
  signal.addEventListener("abort", cancel, { once: true });
  const unsubscribe = useAppStore.subscribe(() => { if (!current()) cancelled.abort(); });
  const url = (endpoint: string, owner = captured.owner) => {
    const value = new URL(`/api/workspace/git/${endpoint}`, apiBase());
    value.searchParams.set("workspace_root", workspaceRoot); appendWorkspaceOwner(value, owner); return value;
  };
  const read = async <T,>(endpoint: string, requestSignal: AbortSignal): Promise<T> => {
    const endpointUrl = url(endpoint);
    if (endpoint === "log") endpointUrl.searchParams.set("limit", "1");
    const response = await fetchWithTimeout(endpointUrl, { headers: authHeaders(), signal: requestSignal });
    if (!response.ok) throw new Error(errorMessageFromResponseText(await response.text(), response.statusText));
    return response.json();
  };
  const load = async (requestSignal: AbortSignal): Promise<CheckoutSnapshot> => {
    const [status, history] = await Promise.all([
      read<CheckoutStatus>("delivery", requestSignal),
      read<{ history_context?: { refs?: ScmHistoryRef[] } }>("log", requestSignal),
    ]);
    if (!status.is_git_repo) throw new Error(isEn ? "The folder does not contain a Git repository." : "当前文件夹没有 Git 仓库。");
    return { status, refs: history.history_context?.refs ?? [] };
  };
  try {
    if (!current()) return;
    let selected = await pickCheckout(load, isEn, cancelled.signal);
    if (!selected || !current()) return;
    let detached = false;
    if (selected.pick.action === "detached") {
      detached = true;
      selected = await pickCheckout(load, isEn, cancelled.signal, true);
      if (!selected || !current()) return;
    }
    const create = selected.pick.action === "create" || selected.pick.action === "createFrom";
    let commit = "", name = "";
    if (create) {
      const initialName = selected.value;
      if (selected.pick.action === "createFrom") {
        const from = await pickCheckout(load, isEn, cancelled.signal, false, true);
        if (!from?.pick.ref || !current()) return;
        commit = from.pick.ref.revision;
        selected = from;
      }
      const existing = selected.snapshot.refs.filter(ref => ref.category === "branches").map(ref => ref.name);
      const answer = initialName || await nativeCodeInput({
        placeHolder: isEn ? "Branch name" : "分支名称",
        prompt: isEn ? "Please provide a new branch name" : "请提供一个新分支名称",
        validateInput: value => existing.includes(sanitizeCodeGitBranchName(value))
          ? isEn ? `Branch "${sanitizeCodeGitBranchName(value)}" already exists` : `分支“${sanitizeCodeGitBranchName(value)}”已存在` : undefined,
      }, cancelled.signal);
      if (!answer || !current()) return;
      name = sanitizeCodeGitBranchName(answer);
      if (!name) return;
    }
    const status = selected.snapshot.status;
    const owner = status.registration_id ? workspaceFileOwner(status) ?? captured.owner : captured.owner;
    const payload = { action: create ? "branch" : detached ? "checkout_detached" : "checkout_ref",
      branch: create ? name : selected.pick.ref?.id ?? "",
      commit_hash: create ? commit : detached ? selected.pick.ref?.revision || selected.pick.ref?.id : "",
      expected_branch: status.branch, expected_registration_id: status.registration_id ?? "" };
    if (!current() || cancelled.signal.aborted) return;
    const response = await fetchWithTimeout(url("delivery", owner), {
      method: "POST", headers: authHeaders({ "content-type": "application/json" }), signal: cancelled.signal, body: JSON.stringify(payload),
    }, { timeoutMs: 60000 });
    if (!response.ok) throw new Error(errorMessageFromResponseText(await response.text(), response.statusText));
    if (current()) await refreshWorkspaceGitSnapshot(workspaceRoot, { captured, invalidateFiles: true });
  } catch (error) {
    if (current() && !cancelled.signal.aborted) throw error;
  } finally { unsubscribe(); signal.removeEventListener("abort", cancel); cancelled.abort(); }
}
